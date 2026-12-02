/**
 * NRCS SNOTEL snowpack adapter — nearest CO SNTL site within 50 km for high elevation
 * or catalog sites with snow_report_links. Includes day-over-day snow depth change.
 * Failure point: AWDB REST timeout / empty parse.
 * Fallback: status error/partial; location payloads get snotel: null.
 */

import { fetchJson, sleep } from '../../lib/http.js';
import { assignNearestWithin, roundKm } from '../../lib/geo.js';
import { toFiniteNumber } from '../../lib/parse.js';

const STATIONS_URL = 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/stations';
const DATA_URL = 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data';
const MAX_DISTANCE_KM = 50;
const MIN_ELEVATION_FT = 7000;
const FORBIDDEN_RETRY_DELAY_MS = 5_000;

/**
 * @param {Date} d
 * @returns {string}
 */
function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

/**
 * Fetch JSON, retrying once on HTTP 403. AWDB occasionally blocks briefly
 * (transient WAF / rate limiting) even though it returns 200 minutes later.
 * The thrown Error carries a numeric `calls` property for meta accounting.
 * @param {string} url
 * @param {{
 *   timeoutMs?: number,
 *   retries?: number,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   forbiddenRetryDelayMs?: number,
 * }} [options]
 * @returns {Promise<{ data: unknown, calls: number }>}
 */
async function fetchJsonWithForbiddenRetry(url, options = {}) {
  const {
    retries = 1,
    sleepFn = sleep,
    forbiddenRetryDelayMs = FORBIDDEN_RETRY_DELAY_MS,
    ...fetchOptions
  } = options;
  let calls = 0;
  /** @type {unknown} */
  let lastErr;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    calls += 1;
    try {
      return { data: await fetchJson(url, { retries: 2, ...fetchOptions }), calls };
    } catch (err) {
      lastErr = err;
      const message = err instanceof Error ? err.message : String(err);
      const status = Number(/^HTTP (\d{3})\b/.exec(message)?.[1]);
      if (status === 403 && attempt < retries) {
        await sleepFn(forbiddenRetryDelayMs * (attempt + 1));
        continue;
      }
      break;
    }
  }

  const err = lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  Object.assign(err, { calls });
  throw err;
}

/**
 * Filter AWDB station list to active CO SNOTEL sites.
 * @param {unknown} raw
 * @returns {{ stationTriplet: string, station_id: string, station_name: string, lat: number, lon: number, elevation_ft: number | null }[]}
 */
export function filterCoSnotelStations(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    if (s.stateCode !== 'CO' || s.networkCode !== 'SNTL') continue;
    const lat = toFiniteNumber(s.latitude);
    const lon = toFiniteNumber(s.longitude);
    if (lat == null || lon == null) continue;
    const triplet = String(s.stationTriplet ?? '');
    if (!triplet) continue;
    out.push({
      stationTriplet: triplet,
      station_id: String(s.stationId ?? triplet.split(':')[0] ?? triplet),
      station_name: String(s.name ?? triplet),
      lat,
      lon,
      elevation_ft: toFiniteNumber(s.elevation),
    });
  }
  return out;
}

/**
 * Latest value from AWDB element values array.
 * @param {{ date?: string, value?: unknown }[] | undefined} values
 * @returns {{ value: number | null, date: string | null }}
 */
function latestValue(values) {
  if (!Array.isArray(values) || values.length === 0) return { value: null, date: null };
  const sorted = [...values].sort((a, b) =>
    String(a.date ?? '').localeCompare(String(b.date ?? '')),
  );
  const last = sorted[sorted.length - 1];
  return { value: toFiniteNumber(last?.value), date: last?.date ? String(last.date) : null };
}

/**
 * 24h precip from water-year cumulative PREC (day N − day N-1).
 * @param {{ date?: string, value?: unknown }[] | undefined} values
 * @returns {number | null}
 */
export function precip24hFromPrec(values) {
  if (!Array.isArray(values) || values.length < 2) return null;
  const sorted = [...values].sort((a, b) =>
    String(a.date ?? '').localeCompare(String(b.date ?? '')),
  );
  const a = toFiniteNumber(sorted[sorted.length - 2]?.value);
  const b = toFiniteNumber(sorted[sorted.length - 1]?.value);
  if (a == null || b == null) return null;
  const delta = b - a;
  return delta >= 0 ? Math.round(delta * 100) / 100 : null;
}

/**
 * 24h snow-depth change from daily SNWD (day N − day N-1).
 * Negative deltas are kept (settling / melt); not the same as resort "new snow".
 * @param {{ date?: string, value?: unknown }[] | undefined} values
 * @returns {number | null}
 */
export function snowDepth24hDelta(values) {
  if (!Array.isArray(values) || values.length < 2) return null;
  const sorted = [...values].sort((a, b) =>
    String(a.date ?? '').localeCompare(String(b.date ?? '')),
  );
  const a = toFiniteNumber(sorted[sorted.length - 2]?.value);
  const b = toFiniteNumber(sorted[sorted.length - 1]?.value);
  if (a == null || b == null) return null;
  return Math.round((b - a) * 100) / 100;
}

/**
 * Locations eligible for nearest-SNOTEL assignment: high elevation, or ski towns
 * with curated snow_report_links (even when the town site is under 7,000 ft).
 * @param {import('../../lib/types.js').Location} loc
 * @returns {boolean}
 */
export function isSnotelEligibleLocation(loc) {
  if (!loc) return false;
  if (loc.elevation_ft != null && Number(loc.elevation_ft) > MIN_ELEVATION_FT) return true;
  const links = loc.snow_report_links;
  return Array.isArray(links) && links.length > 0;
}

/**
 * Merge station metadata with AWDB data payload.
 * @param {ReturnType<typeof filterCoSnotelStations>} stations
 * @param {unknown} dataRaw
 * @returns {Map<string, object>}
 */
export function mergeSnotelData(stations, dataRaw) {
  /** @type {Map<string, object>} */
  const byTriplet = new Map();
  const metaByTriplet = new Map(stations.map((s) => [s.stationTriplet, s]));
  if (!Array.isArray(dataRaw)) return byTriplet;

  for (const row of dataRaw) {
    const triplet = String(row?.stationTriplet ?? '');
    const meta = metaByTriplet.get(triplet);
    if (!meta) continue;
    /** @type {Record<string, any>} */
    const elements = {};
    for (const block of row?.data ?? []) {
      const code = block?.stationElement?.elementCode;
      if (!code) continue;
      elements[code] = block.values;
    }
    const snwd = latestValue(elements.SNWD);
    const wteq = latestValue(elements.WTEQ);
    const tobs = latestValue(elements.TOBS);
    const observed = snwd.date || wteq.date || tobs.date || null;
    byTriplet.set(triplet, {
      station_name: meta.station_name,
      station_id: meta.station_id,
      stationTriplet: triplet,
      lat: meta.lat,
      lon: meta.lon,
      elevation_ft: meta.elevation_ft,
      snow_depth_in: snwd.value,
      snow_depth_24h_delta_in: snowDepth24hDelta(elements.SNWD),
      swe_in: wteq.value,
      air_temp_f: tobs.value,
      precipitation_24h_in: precip24hFromPrec(elements.PREC),
      observed,
      url: `https://wcc.sc.egov.usda.gov/nwcc/site?siteno=${encodeURIComponent(meta.station_id)}`,
    });
  }
  return byTriplet;
}

/**
 * @param {import('../../lib/types.js').Location[]} locations
 * @param {Map<string, any>} stationsByTriplet
 * @param {string} [fetchedAt]
 * @returns {Map<string, object>}
 */
export function assignNearestSnotel(
  locations,
  stationsByTriplet,
  fetchedAt = new Date().toISOString(),
) {
  const candidates = [...stationsByTriplet.values()];
  const eligible = locations.filter(isSnotelEligibleLocation);
  return assignNearestWithin(eligible, candidates, MAX_DISTANCE_KM, (nearest) => {
    const s = nearest.point;
    return {
      station_name: s.station_name,
      station_id: s.station_id,
      distance_km: roundKm(nearest.distanceKm),
      elevation_ft: s.elevation_ft,
      snow_depth_in: s.snow_depth_in,
      snow_depth_24h_delta_in: s.snow_depth_24h_delta_in,
      swe_in: s.swe_in,
      air_temp_f: s.air_temp_f,
      precipitation_24h_in: s.precipitation_24h_in,
      observed: s.observed,
      fetchedAt,
      url: s.url,
    };
  });
}

/**
 * @param {import('../../lib/types.js').Location[]} locations
 * @param {{ sleepFn?: (ms: number) => Promise<void>, forbiddenRetryDelayMs?: number }} [opts]
 * @returns {Promise<{ status: string, bySlug: Map<string, object>, error?: string, calls: number }>}
 */
export async function fetchSnotel(locations, opts = {}) {
  const bySlug = new Map();
  let calls = 0;
  const retryOpts = {
    sleepFn: opts.sleepFn,
    forbiddenRetryDelayMs: opts.forbiddenRetryDelayMs,
  };

  try {
    const stationsResult = await fetchJsonWithForbiddenRetry(STATIONS_URL, {
      timeoutMs: 90_000,
      retries: 1,
      ...retryOpts,
    });
    calls += stationsResult.calls;
    const stations = filterCoSnotelStations(stationsResult.data);
    if (stations.length === 0) {
      return { status: 'error', bySlug, error: 'no CO SNOTEL stations found', calls };
    }

    const end = new Date();
    const begin = new Date(end.getTime() - 2 * 24 * 60 * 60_000);
    const triplets = stations.map((s) => s.stationTriplet).join(',');
    const dataUrl =
      `${DATA_URL}?stationTriplets=${triplets}` +
      `&elements=SNWD,WTEQ,PREC,TOBS&duration=DAILY` +
      `&beginDate=${isoDate(begin)}&endDate=${isoDate(end)}`;

    const dataResult = await fetchJsonWithForbiddenRetry(dataUrl, {
      timeoutMs: 120_000,
      retries: 1,
      ...retryOpts,
    });
    calls += dataResult.calls;
    const merged = mergeSnotelData(stations, dataResult.data);
    if (merged.size === 0) {
      return { status: 'error', bySlug, error: 'no SNOTEL readings parsed', calls };
    }

    const assigned = assignNearestSnotel(locations, merged);
    for (const [slug, row] of assigned) bySlug.set(slug, row);

    return {
      status: bySlug.size > 0 ? 'ok' : 'partial',
      bySlug,
      calls,
      ...(bySlug.size === 0
        ? { error: 'no SNOTEL stations within 50 km of high-elevation locations' }
        : {}),
    };
  } catch (err) {
    if (err && typeof err === 'object' && typeof err.calls === 'number') {
      calls += err.calls;
    }
    return {
      status: 'error',
      bySlug,
      error: err instanceof Error ? err.message : String(err),
      calls,
    };
  }
}
