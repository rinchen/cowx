/**
 * AirNow observations — grid-deduped lat/lon then nearest-assign to all locations.
 * Failure point: missing key, rate limits.
 * Fallback: skipped/error/partial.
 *
 * Uses the 2026 replacement service `/aq/observation/current/ziplatlong/`.
 * The legacy `/aq/observation/latLong/current/` endpoint was retired on
 * 2026-10-01 and now returns HTTP 410. The new response is camelCase:
 * `nowcastAQI`, `aqiCategoryName`, `reportingAreaName`, `parameterName`
 * (with `OZONE` instead of `O3`), and a string `hourObserved`.
 */

import { fetchJson, sleep } from '../../lib/http.js';
import { assignNearestWithin, roundKm } from '../../lib/geo.js';
import { toFiniteNumber } from '../../lib/parse.js';

const GRID = 0.2;
const DELAY_MS = 350;

/** Keep the published shape stable for the UI (`O3`, not `OZONE`). */
const PARAMETER_ALIASES = new Map([['OZONE', 'O3']]);

/**
 * @param {number} n
 * @param {number} step
 */
function roundGrid(n, step) {
  return Math.round(n / step) * step;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function parameterName(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  return PARAMETER_ALIASES.get(raw.toUpperCase()) ?? raw;
}

/**
 * Normalize `hourObserved` (new API: `"09:00"`; legacy: `12`) to `HH:MM`.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeHour(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const match = raw.match(/^(\d{1,2})(?::(\d{2}))?/);
  if (!match) return raw;
  return `${match[1].padStart(2, '0')}:${match[2] ?? '00'}`;
}

/**
 * Build the display timestamp from either the new or legacy response shape.
 * @param {unknown} date
 * @param {unknown} hour
 * @returns {string | null}
 */
function observedAt(date, hour) {
  const day = date == null ? '' : String(date).trim();
  if (!day) return null;
  const time = normalizeHour(hour);
  return time ? `${day} ${time}` : day;
}

/**
 * Normalize one AirNow row (new camelCase or legacy PascalCase).
 * @param {Record<string, any>} row
 */
function normalizeObservation(row) {
  return {
    parameter: parameterName(row.parameterName ?? row.ParameterName),
    aqi: toFiniteNumber(row.nowcastAQI ?? row.AQI ?? row.aqi),
    category: row.aqiCategoryName ?? row.Category?.Name ?? null,
    reporting_area: row.reportingAreaName ?? row.ReportingArea ?? null,
    observed: observedAt(
      row.dateObserved ?? row.DateObserved,
      row.hourObserved ?? row.HourObserved,
    ),
  };
}

/**
 * @param {import('../../lib/types.js').Location[]} locations
 * @param {{ AIRNOW_API_KEY?: string }} env
 */
export async function fetchAirNow(locations, env = process.env) {
  const bySlug = new Map();
  let calls = 0;
  const key = env.AIRNOW_API_KEY;
  if (!key) {
    return { status: 'skipped', bySlug, calls, error: 'AIRNOW_API_KEY not set' };
  }

  /** @type {Map<string, { lat: number, lon: number }>} */
  const gridPoints = new Map();
  for (const loc of locations) {
    const gLat = roundGrid(loc.lat, GRID);
    const gLon = roundGrid(loc.lon, GRID);
    const gk = `${gLat.toFixed(2)},${gLon.toFixed(2)}`;
    if (!gridPoints.has(gk)) {
      gridPoints.set(gk, { lat: gLat, lon: gLon });
    }
  }

  /** @type {Array<{ lat: number, lon: number, payload: object }>} */
  const samples = [];
  const errors = [];

  let i = 0;
  for (const point of gridPoints.values()) {
    if (i > 0) await sleep(DELAY_MS);
    i += 1;
    try {
      calls += 1;
      const url =
        `https://www.airnowapi.org/aq/observation/current/ziplatlong/?format=application/json` +
        `&latitude=${point.lat}&longitude=${point.lon}` +
        `&API_KEY=${encodeURIComponent(key)}`;
      const data = await fetchJson(url, { timeoutMs: 20_000, retries: 1 });
      if (!Array.isArray(data) || data.length === 0) continue;

      const rows = data
        .map((row) => normalizeObservation(row))
        .filter((row) => row.parameter != null || row.aqi != null);
      if (rows.length === 0) continue;
      const byParam = {};
      for (const row of rows) {
        if (!row.parameter) continue;
        byParam[row.parameter] = {
          aqi: row.aqi,
          category: row.category,
          reporting_area: row.reporting_area,
          observed: row.observed,
        };
      }
      const overall = rows.reduce(
        (best, row) => (best == null || (row.aqi ?? -1) > (best.aqi ?? -1) ? row : best),
        null,
      );

      samples.push({
        lat: point.lat,
        lon: point.lon,
        payload: {
          aqi: overall?.aqi ?? null,
          category: overall?.category ?? null,
          parameter: overall?.parameter ?? null,
          reporting_area: overall?.reporting_area ?? null,
          observed: overall?.observed ?? null,
          by_parameter: byParam,
          url: 'https://www.airnow.gov/',
        },
      });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (samples.length === 0) {
    return {
      status: errors.length ? 'error' : 'partial',
      bySlug,
      error: errors.slice(0, 5).join('; ') || 'no AirNow observations',
      calls,
    };
  }

  const assigned = assignNearestWithin(locations, samples, 80, (nearest) => ({
    ...nearest.point.payload,
    distance_km: roundKm(nearest.distanceKm),
  }));
  for (const [slug, row] of assigned) bySlug.set(slug, row);

  const status =
    errors.length || bySlug.size < locations.length * 0.7
      ? 'partial'
      : bySlug.size
        ? 'ok'
        : 'partial';

  return {
    status,
    bySlug,
    error: errors.length ? errors.slice(0, 5).join('; ') : undefined,
    calls,
  };
}
