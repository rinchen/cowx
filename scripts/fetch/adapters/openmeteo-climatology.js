/**
 * Open-Meteo ERA5 archive → day-of-year climatology (1991–2020 normals window).
 * Failure point: archive timeout / 429 / weighted-call limits.
 * Fallback: return error/partial/skipped; orchestrator carries forward prior climatology.
 */

import { fetchJson, isExhaustedQuotaError, sleep } from '../../lib/http.js';
import { openMeteoBaseUrl, withOpenMeteoKey } from '../../lib/openmeteo.js';

/** Standard NOAA-style normals window (reanalysis, not station normals). */
export const CLIMATOLOGY_PERIOD_START = '1991-01-01';
export const CLIMATOLOGY_PERIOD_END = '2020-12-31';
export const CLIMATOLOGY_SOURCE = 'open-meteo-era5';

/** Refresh when older than this (monthly gate). */
export const CLIMATOLOGY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const CHUNK = 1;
const CHUNK_DELAY_MS = 18_000;
const RETRY_BACKOFF_MS = 90_000;
const SLICE_DELAY_MS = 4_000;
/** Cap unique ERA5 cells per orchestrator run (cold-start; ~45-min job). */
export const DEFAULT_MAX_LOCS_PER_RUN = 16;
/** ERA5 native grid ~0.25° — share one archive fetch across nearby catalog points. */
export const ERA5_CELL_STEP = 0.25;
/** Year span per archive request (longer = fewer calls, heavier weight). */
const YEARS_PER_SLICE = 10;

/**
 * Snap lat/lon to an ERA5-sized cell key (shared normals within the cell).
 * @param {number} lat
 * @param {number} lon
 * @param {number} [step]
 * @returns {string}
 */
export function era5CellKey(lat, lon, step = ERA5_CELL_STEP) {
  const snap = (v) => Math.round(Number(v) / step) * step;
  return `${snap(lat).toFixed(2)},${snap(lon).toFixed(2)}`;
}

/**
 * Cell-center coordinates for archive requests.
 * @param {string} key
 * @returns {{ lat: number, lon: number } | null}
 */
export function era5CellCenter(key) {
  const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(String(key));
  if (!m) return null;
  return { lat: Number(m[1]), lon: Number(m[2]) };
}

/** Leap-year cumulative days before each month (Jan=0). */
const LEAP_CUM_BEFORE_MONTH = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];

/**
 * Climate calendar index 0–365 (Jan 1 … Dec 31, with slot 59 = Feb 29).
 * Non-leap years never write slot 59; March–Dec still map to leap-year DOY slots.
 * @param {string} isoDate YYYY-MM-DD
 * @returns {number | null}
 */
export function climateDoyIndex(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate).slice(0, 10));
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (month === 2 && day === 29) return 59;
  const before = LEAP_CUM_BEFORE_MONTH[month - 1];
  if (before == null) return null;
  const idx = before + day - 1;
  return idx >= 0 && idx < 366 ? idx : null;
}

/**
 * @param {number | null | undefined} v
 * @returns {number | null}
 */
function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Aggregate daily archive series into 366-slot DOY means.
 * @param {{
 *   time?: string[],
 *   temperature_2m_max?: (number | null)[],
 *   temperature_2m_min?: (number | null)[],
 *   precipitation_sum?: (number | null)[],
 * }} daily
 * @returns {{
 *   temperature_2m_max: (number | null)[],
 *   temperature_2m_min: (number | null)[],
 *   precipitation_sum: (number | null)[],
 * }}
 */
export function aggregateDailyToDoy(daily) {
  const times = Array.isArray(daily?.time) ? daily.time : [];
  const tmax = Array.isArray(daily?.temperature_2m_max) ? daily.temperature_2m_max : [];
  const tmin = Array.isArray(daily?.temperature_2m_min) ? daily.temperature_2m_min : [];
  const precip = Array.isArray(daily?.precipitation_sum) ? daily.precipitation_sum : [];

  const sumMax = new Float64Array(366);
  const sumMin = new Float64Array(366);
  const sumPrecip = new Float64Array(366);
  const nMax = new Uint16Array(366);
  const nMin = new Uint16Array(366);
  const nPrecip = new Uint16Array(366);

  for (let i = 0; i < times.length; i += 1) {
    const idx = climateDoyIndex(String(times[i]));
    if (idx == null) continue;
    const hi = numOrNull(tmax[i]);
    if (hi != null) {
      sumMax[idx] += hi;
      nMax[idx] += 1;
    }
    const lo = numOrNull(tmin[i]);
    if (lo != null) {
      sumMin[idx] += lo;
      nMin[idx] += 1;
    }
    const p = numOrNull(precip[i]);
    if (p != null) {
      sumPrecip[idx] += p;
      nPrecip[idx] += 1;
    }
  }

  /** @type {(number | null)[]} */
  const outMax = new Array(366);
  /** @type {(number | null)[]} */
  const outMin = new Array(366);
  /** @type {(number | null)[]} */
  const outPrecip = new Array(366);
  for (let i = 0; i < 366; i += 1) {
    outMax[i] = nMax[i] ? Math.round((sumMax[i] / nMax[i]) * 10) / 10 : null;
    outMin[i] = nMin[i] ? Math.round((sumMin[i] / nMin[i]) * 10) / 10 : null;
    outPrecip[i] = nPrecip[i] ? Math.round((sumPrecip[i] / nPrecip[i]) * 1000) / 1000 : null;
  }
  return {
    temperature_2m_max: outMax,
    temperature_2m_min: outMin,
    precipitation_sum: outPrecip,
  };
}

/**
 * Merge two DOY mean blocks by weighted average using sample counts.
 * When counts are unknown (prior means only), prefer `next` when present.
 * @param {ReturnType<typeof aggregateDailyToDoy> | null} prior
 * @param {ReturnType<typeof aggregateDailyToDoy>} next
 * @returns {ReturnType<typeof aggregateDailyToDoy>}
 */
export function mergeDoyMeans(prior, next) {
  if (!prior) return next;
  /** @type {(number | null)[]} */
  const temperature_2m_max = new Array(366);
  /** @type {(number | null)[]} */
  const temperature_2m_min = new Array(366);
  /** @type {(number | null)[]} */
  const precipitation_sum = new Array(366);
  for (let i = 0; i < 366; i += 1) {
    temperature_2m_max[i] = next.temperature_2m_max[i] ?? prior.temperature_2m_max[i] ?? null;
    temperature_2m_min[i] = next.temperature_2m_min[i] ?? prior.temperature_2m_min[i] ?? null;
    precipitation_sum[i] = next.precipitation_sum[i] ?? prior.precipitation_sum[i] ?? null;
  }
  return { temperature_2m_max, temperature_2m_min, precipitation_sum };
}

/**
 * Accumulate raw daily rows into running DOY sums (for multi-slice fetches).
 * @returns {{
 *   sumMax: Float64Array,
 *   sumMin: Float64Array,
 *   sumPrecip: Float64Array,
 *   nMax: Uint16Array,
 *   nMin: Uint16Array,
 *   nPrecip: Uint16Array,
 * }}
 */
export function createDoyAccumulators() {
  return {
    sumMax: new Float64Array(366),
    sumMin: new Float64Array(366),
    sumPrecip: new Float64Array(366),
    nMax: new Uint16Array(366),
    nMin: new Uint16Array(366),
    nPrecip: new Uint16Array(366),
  };
}

/**
 * @param {ReturnType<typeof createDoyAccumulators>} acc
 * @param {{
 *   time?: string[],
 *   temperature_2m_max?: (number | null)[],
 *   temperature_2m_min?: (number | null)[],
 *   precipitation_sum?: (number | null)[],
 * }} daily
 */
export function accumulateDailyIntoDoy(acc, daily) {
  const times = Array.isArray(daily?.time) ? daily.time : [];
  const tmax = Array.isArray(daily?.temperature_2m_max) ? daily.temperature_2m_max : [];
  const tmin = Array.isArray(daily?.temperature_2m_min) ? daily.temperature_2m_min : [];
  const precip = Array.isArray(daily?.precipitation_sum) ? daily.precipitation_sum : [];
  for (let i = 0; i < times.length; i += 1) {
    const idx = climateDoyIndex(String(times[i]));
    if (idx == null) continue;
    const hi = numOrNull(tmax[i]);
    if (hi != null) {
      acc.sumMax[idx] += hi;
      acc.nMax[idx] += 1;
    }
    const lo = numOrNull(tmin[i]);
    if (lo != null) {
      acc.sumMin[idx] += lo;
      acc.nMin[idx] += 1;
    }
    const p = numOrNull(precip[i]);
    if (p != null) {
      acc.sumPrecip[idx] += p;
      acc.nPrecip[idx] += 1;
    }
  }
}

/**
 * @param {ReturnType<typeof createDoyAccumulators>} acc
 * @returns {ReturnType<typeof aggregateDailyToDoy>}
 */
export function finalizeDoyAccumulators(acc) {
  /** @type {(number | null)[]} */
  const temperature_2m_max = new Array(366);
  /** @type {(number | null)[]} */
  const temperature_2m_min = new Array(366);
  /** @type {(number | null)[]} */
  const precipitation_sum = new Array(366);
  for (let i = 0; i < 366; i += 1) {
    temperature_2m_max[i] = acc.nMax[i]
      ? Math.round((acc.sumMax[i] / acc.nMax[i]) * 10) / 10
      : null;
    temperature_2m_min[i] = acc.nMin[i]
      ? Math.round((acc.sumMin[i] / acc.nMin[i]) * 10) / 10
      : null;
    precipitation_sum[i] = acc.nPrecip[i]
      ? Math.round((acc.sumPrecip[i] / acc.nPrecip[i]) * 1000) / 1000
      : null;
  }
  return { temperature_2m_max, temperature_2m_min, precipitation_sum };
}

/**
 * @param {string} start YYYY-MM-DD
 * @param {string} end YYYY-MM-DD
 * @param {number} [yearsPerSlice]
 * @returns {{ start: string, end: string }[]}
 */
export function yearSlices(start, end, yearsPerSlice = 5) {
  const startY = Number(start.slice(0, 4));
  const endY = Number(end.slice(0, 4));
  /** @type {{ start: string, end: string }[]} */
  const slices = [];
  for (let y = startY; y <= endY; y += yearsPerSlice) {
    const sliceStart = y === startY ? start : `${y}-01-01`;
    const lastY = Math.min(y + yearsPerSlice - 1, endY);
    const sliceEnd = lastY === endY ? end : `${lastY}-12-31`;
    slices.push({ start: sliceStart, end: sliceEnd });
  }
  return slices;
}

/**
 * @param {import('../../lib/types.js').Location[]} chunk
 * @param {string} startDate
 * @param {string} endDate
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
function buildArchiveUrl(chunk, startDate, endDate, env = process.env) {
  const lats = chunk.map((l) => l.lat).join(',');
  const lons = chunk.map((l) => l.lon).join(',');
  return withOpenMeteoKey(
    `${openMeteoBaseUrl('archive', env)}/v1/archive?latitude=${lats}&longitude=${lons}` +
      `&start_date=${startDate}&end_date=${endDate}` +
      `&daily=temperature_2m_max,temperature_2m_min,precipitation_sum` +
      `&temperature_unit=fahrenheit&precipitation_unit=inch&timezone=America%2FDenver`,
    env,
  );
}

/**
 * @param {unknown} climatology
 * @param {number} [nowMs]
 * @param {number} [maxAgeMs]
 * @returns {boolean}
 */
export function climatologyIsFresh(
  climatology,
  nowMs = Date.now(),
  maxAgeMs = CLIMATOLOGY_MAX_AGE_MS,
) {
  if (!climatology || typeof climatology !== 'object') return false;
  const fetchedAt = /** @type {{ fetchedAt?: unknown }} */ (climatology).fetchedAt;
  if (typeof fetchedAt !== 'string') return false;
  const t = Date.parse(fetchedAt);
  if (!Number.isFinite(t)) return false;
  const doy = /** @type {{ doy?: unknown }} */ (climatology).doy;
  if (!doy || typeof doy !== 'object') return false;
  const tmax = /** @type {{ temperature_2m_max?: unknown }} */ (doy).temperature_2m_max;
  if (!Array.isArray(tmax) || tmax.length < 365) return false;
  return nowMs - t < maxAgeMs;
}

/**
 * Build climatology payload from DOY means.
 * @param {ReturnType<typeof aggregateDailyToDoy>} doy
 * @param {string} [fetchedAt]
 */
export function buildClimatologyPayload(doy, fetchedAt = new Date().toISOString()) {
  return {
    fetchedAt,
    periodStart: CLIMATOLOGY_PERIOD_START,
    periodEnd: CLIMATOLOGY_PERIOD_END,
    source: CLIMATOLOGY_SOURCE,
    doy,
  };
}

/**
 * Pick unique ERA5 cells (up to maxCells) and map each cell → catalog slugs.
 * @param {import('../../lib/types.js').Location[]} locations
 * @param {number} maxCells
 * @returns {{
 *   reps: import('../../lib/types.js').Location[],
 *   cellToSlugs: Map<string, string[]>,
 *   slugCount: number,
 * }}
 */
export function selectEra5CellTargets(locations, maxCells) {
  /** @type {import('../../lib/types.js').Location[]} */
  const reps = [];
  /** @type {Map<string, string[]>} */
  const cellToSlugs = new Map();
  const cap = Math.max(0, maxCells);
  for (const loc of locations) {
    const key = era5CellKey(loc.lat, loc.lon);
    const existing = cellToSlugs.get(key);
    if (existing) {
      existing.push(loc.slug);
      continue;
    }
    if (reps.length >= cap) continue;
    const center = era5CellCenter(key);
    reps.push({
      ...loc,
      lat: center?.lat ?? loc.lat,
      lon: center?.lon ?? loc.lon,
    });
    cellToSlugs.set(key, [loc.slug]);
  }
  let slugCount = 0;
  for (const slugs of cellToSlugs.values()) slugCount += slugs.length;
  return { reps, cellToSlugs, slugCount };
}

/**
 * @param {import('../../lib/types.js').Location[]} locations
 * @param {{
 *   maxLocs?: number,
 *   periodStart?: string,
 *   periodEnd?: string,
 *   fetchJsonFn?: typeof fetchJson,
 *   sleepFn?: typeof sleep,
 * }} [opts]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {Promise<{
 *   status: 'ok' | 'partial' | 'error' | 'skipped',
 *   bySlug: Map<string, object>,
 *   calls: number,
 *   error?: string,
 * }>}
 */
export async function fetchOpenMeteoClimatology(locations, opts = {}, env = process.env) {
  const maxLocs = opts.maxLocs ?? DEFAULT_MAX_LOCS_PER_RUN;
  const periodStart = opts.periodStart ?? CLIMATOLOGY_PERIOD_START;
  const periodEnd = opts.periodEnd ?? CLIMATOLOGY_PERIOD_END;
  const fetchJsonFn = opts.fetchJsonFn ?? fetchJson;
  const sleepFn = opts.sleepFn ?? sleep;

  if (!locations.length) {
    return { status: 'skipped', bySlug: new Map(), calls: 0 };
  }

  const {
    reps: targets,
    cellToSlugs,
    slugCount,
  } = selectEra5CellTargets(locations, Math.max(0, maxLocs));
  const slices = yearSlices(periodStart, periodEnd, YEARS_PER_SLICE);
  /** @type {Map<string, ReturnType<typeof createDoyAccumulators>>} */
  const accByCell = new Map();
  for (const loc of targets) {
    accByCell.set(era5CellKey(loc.lat, loc.lon), createDoyAccumulators());
  }

  let calls = 0;
  /** @type {string[]} */
  const errors = [];
  /** Daily/hourly quota wall — stop instead of backing off per slice. */
  let quotaExhausted = false;

  outer: for (let i = 0; i < targets.length; i += CHUNK) {
    if (i > 0) await sleepFn(CHUNK_DELAY_MS);
    const chunk = targets.slice(i, i + CHUNK);
    console.log(
      `openmeteo-climatology: cell ${i + 1}–${Math.min(i + CHUNK, targets.length)}/${targets.length}` +
        ` (${chunk.map((l) => l.slug).join(', ')}; ${slugCount} locs in batch)`,
    );
    for (let s = 0; s < slices.length; s += 1) {
      if (s > 0) await sleepFn(SLICE_DELAY_MS);
      const { start, end } = slices[s];
      try {
        calls += 1;
        const data = await fetchJsonFn(buildArchiveUrl(chunk, start, end, env), {
          timeoutMs: 120_000,
        });
        const results = Array.isArray(data) ? data : [data];
        for (let j = 0; j < chunk.length; j += 1) {
          const loc = chunk[j];
          const r = results[j];
          const daily = r?.daily;
          const acc = accByCell.get(era5CellKey(loc.lat, loc.lon));
          if (!daily || !acc) continue;
          accumulateDailyIntoDoy(acc, daily);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${chunk.map((l) => l.slug).join(',')}/${start}…${end}: ${msg}`);
        if (isExhaustedQuotaError(err)) {
          quotaExhausted = true;
          console.warn(
            'openmeteo-climatology: daily/hourly quota exhausted — aborting remaining cells',
          );
          break outer;
        }
        if (msg.includes('429')) {
          console.warn('openmeteo-climatology: 429 — backing off 65s');
          await sleepFn(RETRY_BACKOFF_MS);
          // Retry this slice once after backoff
          try {
            calls += 1;
            const data = await fetchJsonFn(buildArchiveUrl(chunk, start, end, env), {
              timeoutMs: 120_000,
            });
            const results = Array.isArray(data) ? data : [data];
            for (let j = 0; j < chunk.length; j += 1) {
              const loc = chunk[j];
              const r = results[j];
              const daily = r?.daily;
              const acc = accByCell.get(era5CellKey(loc.lat, loc.lon));
              if (!daily || !acc) continue;
              accumulateDailyIntoDoy(acc, daily);
            }
          } catch (err2) {
            errors.push(
              `retry ${chunk.map((l) => l.slug).join(',')}/${start}: ${err2 instanceof Error ? err2.message : String(err2)}`,
            );
            if (isExhaustedQuotaError(err2)) {
              quotaExhausted = true;
              console.warn(
                'openmeteo-climatology: daily/hourly quota exhausted — aborting remaining cells',
              );
              break outer;
            }
            await sleepFn(RETRY_BACKOFF_MS);
          }
        } else {
          await sleepFn(5_000);
        }
      }
    }
  }

  if (quotaExhausted) {
    console.warn('openmeteo-climatology: quota exhausted — publishing any partial cells');
  }

  /** @type {Map<string, object>} */
  const bySlug = new Map();
  const fetchedAt = new Date().toISOString();
  for (const loc of targets) {
    const key = era5CellKey(loc.lat, loc.lon);
    const acc = accByCell.get(key);
    if (!acc) continue;
    const doy = finalizeDoyAccumulators(acc);
    const filled = doy.temperature_2m_max.filter((v) => v != null).length;
    if (filled < 300) continue;
    const payload = buildClimatologyPayload(doy, fetchedAt);
    for (const slug of cellToSlugs.get(key) ?? [loc.slug]) {
      bySlug.set(slug, payload);
    }
  }

  const coverage = bySlug.size / Math.max(slugCount, 1);
  console.log(
    `openmeteo-climatology: coverage ${bySlug.size}/${slugCount} locs` +
      ` via ${targets.length} cells (${(coverage * 100).toFixed(1)}%), ${calls} calls`,
  );

  if (bySlug.size === 0) {
    return {
      status: 'error',
      bySlug,
      calls,
      error: errors.join('; ') || 'no climatology rows',
    };
  }
  const cellsCapped = targets.length < selectEra5CellTargets(locations, Infinity).reps.length;
  if (errors.length > 0 || coverage < 0.95 || cellsCapped) {
    return {
      status: 'partial',
      bySlug,
      calls,
      error:
        errors.join('; ') ||
        (cellsCapped
          ? `refreshed ${targets.length} cells / ${bySlug.size} locs (cap ${maxLocs} cells)`
          : `coverage ${(coverage * 100).toFixed(1)}%`),
    };
  }
  return { status: 'ok', bySlug, calls };
}
