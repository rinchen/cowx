/**
 * Open-Meteo Air Quality — PM2.5 / European AQI style fields.
 */

import { fetchJson, isExhaustedQuotaError, isRateLimitError, sleep } from '../../lib/http.js';
import { openMeteoBaseUrl, withOpenMeteoKey } from '../../lib/openmeteo.js';

const CHUNK = 40;
const RETRY_CHUNK = 20;
const DELAY_MS = 8000;
const RETRY_BACKOFF_MS = 60_000;
const SHORT_BACKOFF_MS = 5000;

/**
 * Map one Open-Meteo air-quality `current` block onto payload fields.
 * @param {Record<string, unknown> | null | undefined} cur
 * @returns {object | null}
 */
export function mapOpenMeteoAqCurrent(cur) {
  if (!cur || typeof cur !== 'object') return null;
  return {
    pm25: cur.pm2_5 ?? null,
    pm10: cur.pm10 ?? null,
    co: cur.carbon_monoxide ?? null,
    no2: cur.nitrogen_dioxide ?? null,
    so2: cur.sulphur_dioxide ?? null,
    o3: cur.ozone ?? null,
    european_aqi: cur.european_aqi ?? null,
    us_aqi: cur.us_aqi ?? null,
    time: cur.time ?? null,
  };
}

/**
 * @param {import('../../lib/types.js').Location[]} chunk
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
function buildUrl(chunk, env = process.env) {
  const lats = chunk.map((l) => l.lat).join(',');
  const lons = chunk.map((l) => l.lon).join(',');
  return withOpenMeteoKey(
    `${openMeteoBaseUrl('airQuality', env)}/v1/air-quality?latitude=${lats}&longitude=${lons}` +
      `&current=pm2_5,pm10,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,european_aqi,us_aqi&timezone=America%2FDenver`,
    env,
  );
}

/**
 * @param {import('../../lib/types.js').Location[]} chunk
 * @param {Map<string, object>} bySlug
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {Promise<number>} API calls made
 */
async function fetchChunkOnce(chunk, bySlug, env = process.env) {
  const data = await fetchJson(buildUrl(chunk, env), { timeoutMs: 60_000, retries: 2 });
  const results = Array.isArray(data) ? data : [data];
  for (let j = 0; j < chunk.length; j += 1) {
    const loc = chunk[j];
    const r = results[j];
    const mapped = mapOpenMeteoAqCurrent(r?.current);
    if (!mapped) continue;
    bySlug.set(loc.slug, mapped);
  }
  return 1;
}

/**
 * Fetch one chunk with an immediate retry on failure (parity with openmeteo forecast).
 * @param {import('../../lib/types.js').Location[]} chunk
 * @param {Map<string, object>} bySlug
 * @param {string[]} errors
 * @param {{ rateLimitDelayMs: number, shortBackoffMs: number }} delays
 * @param {{ quotaExhausted: boolean }} state
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {Promise<number>} API calls made
 */
async function fetchChunk(chunk, bySlug, errors, delays, state, env = process.env) {
  try {
    return await fetchChunkOnce(chunk, bySlug, env);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isExhaustedQuotaError(err)) {
      state.quotaExhausted = true;
      errors.push(msg);
      console.warn('openmeteo_aq: daily/hourly quota exhausted — aborting remaining chunks');
      return 1;
    }
    try {
      console.warn(`openmeteo_aq: chunk failed (${msg}); immediate retry`);
      await sleep(isRateLimitError(err) ? delays.rateLimitDelayMs : delays.shortBackoffMs);
      await fetchChunkOnce(chunk, bySlug, env);
      return 2;
    } catch (retryErr) {
      const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      errors.push(retryMsg);
      if (isExhaustedQuotaError(retryErr)) {
        state.quotaExhausted = true;
        console.warn('openmeteo_aq: daily/hourly quota exhausted — aborting remaining chunks');
      } else if (retryMsg.includes('429') || msg.includes('429')) {
        await sleep(delays.rateLimitDelayMs);
      } else {
        await sleep(delays.shortBackoffMs);
      }
      return 2;
    }
  }
}

/**
 * @param {import('../../lib/types.js').Location[]} locations
 * @param {{
 *   delayMs?: number,
 *   rateLimitDelayMs?: number,
 *   retryBackoffMs?: number,
 *   shortBackoffMs?: number,
 * }} [opts]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export async function fetchOpenMeteoAq(locations, opts = {}, env = process.env) {
  const delayMs = opts.delayMs ?? DELAY_MS;
  const rateLimitDelayMs = opts.rateLimitDelayMs ?? RETRY_BACKOFF_MS;
  const retryBackoffMs = opts.retryBackoffMs ?? RETRY_BACKOFF_MS;
  const shortBackoffMs = opts.shortBackoffMs ?? SHORT_BACKOFF_MS;
  const delays = { rateLimitDelayMs, shortBackoffMs };
  const bySlug = new Map();
  let calls = 0;
  const errors = [];
  /** Tracks a daily/hourly quota wall so the whole adapter stops early. */
  const state = { quotaExhausted: false };

  for (let i = 0; i < locations.length && !state.quotaExhausted; i += CHUNK) {
    if (i > 0) await sleep(delayMs);
    const chunk = locations.slice(i, i + CHUNK);
    calls += await fetchChunk(chunk, bySlug, errors, delays, state, env);
  }

  const missing = locations.filter((l) => !bySlug.has(l.slug));
  if (state.quotaExhausted) {
    if (missing.length > 0) {
      console.warn(
        `openmeteo_aq: skipping ${missing.length} missing locations — daily/hourly quota exhausted`,
      );
    }
  } else if (missing.length > 0) {
    console.warn(`openmeteo_aq: retrying ${missing.length} missing locations after backoff`);
    await sleep(retryBackoffMs);
    for (let i = 0; i < missing.length && !state.quotaExhausted; i += RETRY_CHUNK) {
      if (i > 0) await sleep(delayMs);
      const chunk = missing.slice(i, i + RETRY_CHUNK);
      calls += await fetchChunk(chunk, bySlug, errors, delays, state, env);
    }
  }

  if (bySlug.size === 0) {
    return { status: 'error', bySlug, error: errors.join('; ') || 'no data', calls };
  }
  const coverage = bySlug.size / Math.max(locations.length, 1);
  if (coverage < 0.9 || bySlug.size < locations.length) {
    return {
      status: 'partial',
      bySlug,
      error: errors.join('; ') || `coverage ${(coverage * 100).toFixed(1)}%`,
      calls,
    };
  }
  return { status: 'ok', bySlug, calls };
}
