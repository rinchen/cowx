/**
 * Open-Meteo forecast adapter — bulk current/hourly/daily for CO locations.
 * Failure point: API timeout / 429 / weight limits.
 * Fallback: return status error/partial; other adapters still run.
 * NBM thunderstorm % is a second call; if it fails, forecast still publishes without lightning series.
 */

import { buildAstronomy } from '../../lib/astronomy.js';
import { fetchJson, isExhaustedQuotaError, isRateLimitError, sleep } from '../../lib/http.js';
import { openMeteoBaseUrl, withOpenMeteoKey } from '../../lib/openmeteo.js';
import { estimateRfComms } from '../../lib/rf-comms.js';
import { wmoLabel } from '../../lib/wmo.js';
import { nearestHourIndex, precipTodayInches } from '../../../public/js/denver-time.js';

export { wmoLabel, precipTodayInches };

const CHUNK = 20;
const CHUNK_DELAY_MS = 10_000;
const RETRY_BACKOFF_MS = 65_000;
const RETRY_CHUNK = 15;
/** NBM only requests one variable, so it can batch far more sites per call. */
const NBM_CHUNK = 100;
/** Space the NBM calls out after the matching forecast call to avoid bursts. */
const NBM_DELAY_MS = 4_000;

/**
 * @param {import('../../lib/types.js').Location[]} chunk
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
function buildUrl(chunk, env = process.env) {
  const lats = chunk.map((l) => l.lat).join(',');
  const lons = chunk.map((l) => l.lon).join(',');
  return withOpenMeteoKey(
    `${openMeteoBaseUrl('forecast', env)}/v1/forecast?latitude=${lats}&longitude=${lons}` +
      `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,cloud_cover,pressure_msl,surface_pressure,is_day,wind_speed_10m,wind_direction_10m,wind_gusts_10m,precipitation,uv_index,dewpoint_2m,visibility` +
      `&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation,rain,showers,snowfall,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,wind_speed_80m,wind_direction_80m,relative_humidity_2m,dewpoint_2m,cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,visibility,uv_index,soil_temperature_6cm,soil_moisture_3_to_9cm,cape,shortwave_radiation,freezing_level_height,is_day,pressure_msl,temperature_850hPa` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,precipitation_sum,precipitation_probability_max,precipitation_hours,snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,uv_index_max,sunrise,sunset,sunshine_duration,daylight_duration,shortwave_radiation_sum,et0_fao_evapotranspiration,relative_humidity_2m_max,relative_humidity_2m_min,dewpoint_2m_max,dewpoint_2m_min,cloud_cover_mean,visibility_min,cape_max,pressure_msl_mean` +
      `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch&timezone=America%2FDenver&forecast_days=10&forecast_hours=48`,
    env,
  );
}

/**
 * Slice an hourly array to 48 entries (or empty if missing).
 * @param {unknown} arr
 * @returns {unknown[]}
 */
function sliceHourly(arr) {
  return Array.isArray(arr) ? arr.slice(0, 48) : [];
}

/**
 * NOAA NBM thunderstorm probability only (CONUS). Failure is non-fatal.
 * @param {import('../../lib/types.js').Location[]} chunk
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
function buildNbmThunderstormUrl(chunk, env = process.env) {
  const lats = chunk.map((l) => l.lat).join(',');
  const lons = chunk.map((l) => l.lon).join(',');
  return withOpenMeteoKey(
    `${openMeteoBaseUrl('forecast', env)}/v1/gfs?latitude=${lats}&longitude=${lons}` +
      `&hourly=thunderstorm_probability` +
      `&models=ncep_nbm_conus` +
      `&timezone=America%2FDenver&forecast_days=10`,
    env,
  );
}

/**
 * Align NBM thunderstorm % onto forecast hourly timestamps.
 * @param {string[]} forecastTimes
 * @param {string[] | undefined} nbmTimes
 * @param {(number | null)[] | undefined} nbmPct
 * @returns {(number | null)[]}
 */
export function alignThunderstormByTime(forecastTimes, nbmTimes, nbmPct) {
  /** @type {Map<string, number | null>} */
  const byTime = new Map();
  if (Array.isArray(nbmTimes) && Array.isArray(nbmPct)) {
    for (let i = 0; i < nbmTimes.length; i += 1) {
      byTime.set(nbmTimes[i], nbmPct[i] ?? null);
    }
  }
  return forecastTimes.map((t) => (byTime.has(t) ? (byTime.get(t) ?? null) : null));
}

/**
 * Max thunderstorm % per calendar day from hourly series.
 * @param {string[]} hourTimes
 * @param {(number | null)[]} hourPct
 * @param {string[]} dayTimes
 * @returns {(number | null)[]}
 */
export function dailyMaxThunderstorm(hourTimes, hourPct, dayTimes) {
  /** @type {Map<string, number>} */
  const maxByDay = new Map();
  for (let i = 0; i < hourTimes.length; i += 1) {
    const day = String(hourTimes[i]).slice(0, 10);
    const v = hourPct[i];
    if (v == null || Number.isNaN(Number(v))) continue;
    const n = Number(v);
    const prev = maxByDay.get(day);
    if (prev == null || n > prev) maxByDay.set(day, n);
  }
  return dayTimes.map((d) => {
    const key = String(d).slice(0, 10);
    return maxByDay.has(key) ? (maxByDay.get(key) ?? null) : null;
  });
}

/**
 * Nearest hourly thunderstorm % to now (or to `nowMs` for tests).
 * @param {string[]} times
 * @param {(number | null)[]} pct
 * @param {number} [nowMs]
 * @returns {number | null}
 */
export function nearestThunderstormPct(times, pct, nowMs = Date.now()) {
  if (!times.length) return null;
  const best = nearestHourIndex(times, nowMs);
  const v = pct[best];
  return v == null || Number.isNaN(Number(v)) ? null : Number(v);
}

/**
 * @param {any} r
 * @param {string} condition
 */
export function mapResult(r, condition) {
  const cur = r.current;
  const hourlyTimes = r.hourly?.time ? sliceHourly(r.hourly.time) : [];
  const hourlyPrecip = r.hourly?.precipitation ? sliceHourly(r.hourly.precipitation) : [];
  const precipToday = precipTodayInches(
    /** @type {string[]} */ (hourlyTimes),
    /** @type {(number | null)[]} */ (hourlyPrecip),
  );
  return {
    current: {
      temp_f: cur.temperature_2m,
      feels_like_f: cur.apparent_temperature,
      humidity: cur.relative_humidity_2m,
      dewpoint_f: cur.dewpoint_2m ?? null,
      weather_code: cur.weather_code,
      condition,
      cloud_cover: cur.cloud_cover,
      pressure_mb: cur.pressure_msl,
      surface_pressure_mb: cur.surface_pressure ?? null,
      is_day: cur.is_day ?? null,
      wind_speed_mph: cur.wind_speed_10m,
      wind_dir_deg: cur.wind_direction_10m,
      wind_gust_mph: cur.wind_gusts_10m,
      precip_in: cur.precipitation,
      precip_today_in: precipToday,
      visibility_m: cur.visibility ?? null,
      uv_index: cur.uv_index ?? null,
      thunderstorm_probability: null,
    },
    hourly: r.hourly
      ? {
          time: sliceHourly(r.hourly.time),
          temperature_2m: sliceHourly(r.hourly.temperature_2m),
          apparent_temperature: sliceHourly(r.hourly.apparent_temperature),
          precipitation_probability: sliceHourly(r.hourly.precipitation_probability),
          precipitation: sliceHourly(r.hourly.precipitation),
          rain: sliceHourly(r.hourly.rain),
          showers: sliceHourly(r.hourly.showers),
          snowfall: sliceHourly(r.hourly.snowfall),
          weather_code: sliceHourly(r.hourly.weather_code),
          wind_speed_10m: sliceHourly(r.hourly.wind_speed_10m),
          wind_direction_10m: sliceHourly(r.hourly.wind_direction_10m),
          wind_gusts_10m: sliceHourly(r.hourly.wind_gusts_10m),
          wind_speed_80m: sliceHourly(r.hourly.wind_speed_80m),
          wind_direction_80m: sliceHourly(r.hourly.wind_direction_80m),
          relative_humidity_2m: sliceHourly(r.hourly.relative_humidity_2m),
          dewpoint_2m: sliceHourly(r.hourly.dewpoint_2m),
          cloud_cover: sliceHourly(r.hourly.cloud_cover),
          cloud_cover_low: sliceHourly(r.hourly.cloud_cover_low),
          cloud_cover_mid: sliceHourly(r.hourly.cloud_cover_mid),
          cloud_cover_high: sliceHourly(r.hourly.cloud_cover_high),
          visibility: sliceHourly(r.hourly.visibility),
          uv_index: sliceHourly(r.hourly.uv_index),
          soil_temperature_6cm: sliceHourly(r.hourly.soil_temperature_6cm),
          soil_moisture_3_to_9cm: sliceHourly(r.hourly.soil_moisture_3_to_9cm),
          cape: sliceHourly(r.hourly.cape),
          shortwave_radiation: sliceHourly(r.hourly.shortwave_radiation),
          freezing_level_height: sliceHourly(r.hourly.freezing_level_height),
          is_day: sliceHourly(r.hourly.is_day),
          pressure_msl: sliceHourly(r.hourly.pressure_msl),
          temperature_850hPa: sliceHourly(r.hourly.temperature_850hPa),
          thunderstorm_probability: [],
        }
      : null,
    daily: r.daily
      ? {
          time: r.daily.time ?? [],
          weather_code: r.daily.weather_code ?? [],
          temperature_2m_max: r.daily.temperature_2m_max ?? [],
          temperature_2m_min: r.daily.temperature_2m_min ?? [],
          apparent_temperature_max: r.daily.apparent_temperature_max ?? [],
          apparent_temperature_min: r.daily.apparent_temperature_min ?? [],
          precipitation_sum: r.daily.precipitation_sum ?? [],
          precipitation_probability_max: r.daily.precipitation_probability_max ?? [],
          precipitation_hours: r.daily.precipitation_hours ?? [],
          snowfall_sum: r.daily.snowfall_sum ?? [],
          wind_speed_10m_max: r.daily.wind_speed_10m_max ?? [],
          wind_gusts_10m_max: r.daily.wind_gusts_10m_max ?? [],
          wind_direction_10m_dominant: r.daily.wind_direction_10m_dominant ?? [],
          uv_index_max: r.daily.uv_index_max ?? [],
          sunrise: r.daily.sunrise ?? [],
          sunset: r.daily.sunset ?? [],
          sunshine_duration: r.daily.sunshine_duration ?? [],
          daylight_duration: r.daily.daylight_duration ?? [],
          shortwave_radiation_sum: r.daily.shortwave_radiation_sum ?? [],
          et0_fao_evapotranspiration: r.daily.et0_fao_evapotranspiration ?? [],
          relative_humidity_2m_max: r.daily.relative_humidity_2m_max ?? [],
          relative_humidity_2m_min: r.daily.relative_humidity_2m_min ?? [],
          dewpoint_2m_max: r.daily.dewpoint_2m_max ?? [],
          dewpoint_2m_min: r.daily.dewpoint_2m_min ?? [],
          cloud_cover_mean: r.daily.cloud_cover_mean ?? [],
          visibility_min: r.daily.visibility_min ?? [],
          cape_max: r.daily.cape_max ?? [],
          pressure_msl_mean: r.daily.pressure_msl_mean ?? [],
          thunderstorm_probability_max: [],
        }
      : null,
  };
}

/**
 * Merge NBM thunderstorm series into a mapped payload. Mutates `payload`.
 * @param {ReturnType<typeof mapResult>} payload
 * @param {{ time?: string[], thunderstorm_probability?: (number | null)[] } | null | undefined} nbmHourly
 */
export function mergeThunderstormProbability(payload, nbmHourly) {
  if (!payload.hourly || !nbmHourly?.time || !nbmHourly.thunderstorm_probability) return;
  const aligned = alignThunderstormByTime(
    payload.hourly.time,
    nbmHourly.time,
    nbmHourly.thunderstorm_probability,
  );
  payload.hourly.thunderstorm_probability = aligned;
  payload.current.thunderstorm_probability = nearestThunderstormPct(payload.hourly.time, aligned);
  if (payload.daily?.time) {
    // Prefer full NBM hourly series so Day 3–10 get thunderstorm maxima, not only the 48h forecast slice.
    payload.daily.thunderstorm_probability_max = dailyMaxThunderstorm(
      nbmHourly.time,
      nbmHourly.thunderstorm_probability,
      payload.daily.time,
    );
  }
}

/**
 * Attach model-derived RF ducting estimate. Mutates payload.
 * @param {ReturnType<typeof mapResult>} payload
 * @param {number | null | undefined} elevationFt
 */
export function attachRfComms(payload, elevationFt) {
  const times = payload.hourly?.time ?? [];
  const series = payload.hourly?.temperature_850hPa ?? [];
  let t850 = null;
  if (times.length && series.length) {
    const best = nearestHourIndex(/** @type {string[]} */ (times));
    const v = series[best];
    t850 = v == null || Number.isNaN(Number(v)) ? null : Number(v);
  }
  payload.rf_comms = estimateRfComms(payload.current ?? {}, t850, elevationFt);
}

/**
 * Attach computed astronomy for the location. Mutates payload.
 * @param {ReturnType<typeof mapResult> & { astronomy?: unknown }} payload
 * @param {number} lat
 * @param {number} lon
 * @param {Date} [now]
 */
export function attachAstronomy(payload, lat, lon, now = new Date()) {
  payload.astronomy = buildAstronomy(lat, lon, now);
}

/**
 * @param {import('../../lib/types.js').Location[]} chunk
 * @param {Map<string, object>} bySlug
 * @param {string[]} errors
 * @param {{ quotaExhausted: boolean }} state
 * @param {{ sleepFn?: (ms: number) => Promise<void>, nbmDelayMs?: number, rateLimitDelayMs?: number, env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [opts]
 * @returns {Promise<number>} calls made
 */
async function fetchAndMergeNbm(chunk, bySlug, errors, state, opts = {}) {
  const sleepFn = opts.sleepFn ?? sleep;
  const nbmDelayMs = opts.nbmDelayMs ?? NBM_DELAY_MS;
  const rateLimitDelayMs = opts.rateLimitDelayMs ?? RETRY_BACKOFF_MS;
  const env = opts.env ?? process.env;
  let calls = 0;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt === 0 && nbmDelayMs > 0) await sleepFn(nbmDelayMs);
    try {
      calls += 1;
      const data = await fetchJson(buildNbmThunderstormUrl(chunk, env), {
        timeoutMs: 90_000,
        retries: 2,
      });
      const results = Array.isArray(data) ? data : [data];
      for (let j = 0; j < chunk.length; j += 1) {
        const loc = chunk[j];
        const payload = bySlug.get(loc.slug);
        if (!payload) continue;
        const r = results[j];
        mergeThunderstormProbability(
          /** @type {ReturnType<typeof mapResult>} */ (payload),
          r?.hourly ?? null,
        );
      }
      return calls;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Daily/hourly budget is gone — retrying every remaining batch only
      // burns the job timeout.
      if (isExhaustedQuotaError(err)) {
        state.quotaExhausted = true;
        errors.push(`nbm thunderstorm: ${msg}`);
        console.warn('openmeteo: NBM quota exhausted — skipping remaining thunderstorm fetches');
        return calls;
      }
      if (isRateLimitError(err) && attempt === 0) {
        console.warn('openmeteo: NBM 429 — waiting, then retrying batch once');
        await sleepFn(rateLimitDelayMs);
        continue;
      }
      errors.push(`nbm thunderstorm: ${msg}`);
      console.warn(`openmeteo: NBM thunderstorm fetch failed — ${msg}`);
      return calls;
    }
  }

  return calls;
}

/**
 * Fetch NBM thunderstorm probability for every location that got a forecast.
 * NBM needs one variable, so it batches ~5x more sites per request than the
 * full forecast call (17 calls → 4 at 338 locations). Failure is non-fatal.
 * @param {import('../../lib/types.js').Location[]} targets
 * @param {Map<string, object>} bySlug
 * @param {string[]} errors
 * @param {{ quotaExhausted: boolean }} state
 * @param {{ nbmDelayMs?: number, rateLimitDelayMs?: number, env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [opts]
 * @returns {Promise<number>} calls made
 */
async function fetchAndMergeNbmBatches(targets, bySlug, errors, state, opts = {}) {
  const nbmDelayMs = opts.nbmDelayMs ?? NBM_DELAY_MS;
  const rateLimitDelayMs = opts.rateLimitDelayMs ?? RETRY_BACKOFF_MS;
  const env = opts.env ?? process.env;
  let calls = 0;

  for (let i = 0; i < targets.length && !state.quotaExhausted; i += NBM_CHUNK) {
    calls += await fetchAndMergeNbm(targets.slice(i, i + NBM_CHUNK), bySlug, errors, state, {
      nbmDelayMs,
      rateLimitDelayMs,
      env,
    });
  }

  return calls;
}

/**
 * @param {import('../../lib/types.js').Location[]} locations
 * @param {{
 *   chunkDelayMs?: number,
 *   retryBackoffMs?: number,
 *   shortBackoffMs?: number,
 *   rateLimitDelayMs?: number,
 *   nbmDelayMs?: number,
 * }} [opts]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {Promise<{ status: string, bySlug: Map<string, object>, error?: string, calls: number }>}
 */
export async function fetchOpenMeteo(locations, opts = {}, env = process.env) {
  const chunkDelayMs = opts.chunkDelayMs ?? CHUNK_DELAY_MS;
  const retryBackoffMs = opts.retryBackoffMs ?? RETRY_BACKOFF_MS;
  const shortBackoffMs = opts.shortBackoffMs ?? 2000;
  const rateLimitDelayMs = opts.rateLimitDelayMs ?? RETRY_BACKOFF_MS;
  const nbmDelayMs = opts.nbmDelayMs ?? NBM_DELAY_MS;
  const bySlug = new Map();
  let calls = 0;
  const errors = [];
  /**
   * Tracks a daily/hourly quota wall so the whole adapter stops early.
   * `forecastIncomplete` separates a wall hit while fetching forecasts (fatal
   * for this run) from one hit during the optional NBM pass (non-fatal).
   */
  const state = { quotaExhausted: false, forecastIncomplete: false };

  /**
   * @param {import('../../lib/types.js').Location[]} chunk
   * @returns {Promise<boolean>}
   */
  async function fetchForecastChunk(chunk) {
    calls += 1;
    const data = await fetchJson(buildUrl(chunk, env), { timeoutMs: 90_000, retries: 2 });
    const results = Array.isArray(data) ? data : [data];
    for (let j = 0; j < chunk.length; j += 1) {
      const loc = chunk[j];
      const r = results[j];
      if (!r?.current) continue;
      const mapped = mapResult(r, wmoLabel(r.current.weather_code));
      attachRfComms(mapped, loc.elevation_ft);
      attachAstronomy(mapped, loc.lat, loc.lon);
      bySlug.set(loc.slug, mapped);
    }
    return true;
  }

  for (let i = 0; i < locations.length && !state.quotaExhausted; i += CHUNK) {
    if (i > 0) await sleep(chunkDelayMs);
    const chunk = locations.slice(i, i + CHUNK);
    try {
      await fetchForecastChunk(chunk);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A daily/hourly quota wall will not clear inside this run: stop now
      // instead of sleeping 65 s per remaining chunk (two 429s per run used to
      // stretch the fetch job to ~50 minutes and block the stale-data watchdog).
      if (isExhaustedQuotaError(err)) {
        state.quotaExhausted = true;
        state.forecastIncomplete = true;
        errors.push(msg);
        console.warn('openmeteo: daily/hourly quota exhausted — aborting remaining chunks');
        break;
      }
      // One immediate retry for transient network failures before recording the chunk as failed.
      try {
        console.warn(`openmeteo: chunk failed (${msg}); immediate retry`);
        await sleep(isRateLimitError(err) ? rateLimitDelayMs : shortBackoffMs);
        await fetchForecastChunk(chunk);
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        errors.push(retryMsg);
        if (isExhaustedQuotaError(retryErr)) {
          state.quotaExhausted = true;
          state.forecastIncomplete = true;
          console.warn('openmeteo: daily/hourly quota exhausted — aborting remaining chunks');
          break;
        }
        if (isRateLimitError(retryErr) || isRateLimitError(err)) {
          console.warn('openmeteo: 429 — backing off 65s');
          await sleep(rateLimitDelayMs);
        } else {
          await sleep(shortBackoffMs > 0 ? 5000 : 0);
        }
      }
    }
  }

  const missing = locations.filter((l) => !bySlug.has(l.slug));
  if (state.quotaExhausted) {
    if (missing.length > 0) {
      console.warn(
        `openmeteo: skipping ${missing.length} missing locations — daily/hourly quota exhausted`,
      );
    }
  } else if (missing.length > 0) {
    console.warn(`openmeteo: retrying ${missing.length} missing locations after backoff`);
    await sleep(retryBackoffMs);
    for (let i = 0; i < missing.length; i += RETRY_CHUNK) {
      if (i > 0) await sleep(chunkDelayMs);
      const chunk = missing.slice(i, i + RETRY_CHUNK);
      try {
        calls += 1;
        const data = await fetchJson(buildUrl(chunk, env), { timeoutMs: 90_000, retries: 2 });
        const results = Array.isArray(data) ? data : [data];
        for (let j = 0; j < chunk.length; j += 1) {
          const loc = chunk[j];
          const r = results[j];
          if (!r?.current) continue;
          const mapped = mapResult(r, wmoLabel(r.current.weather_code));
          attachRfComms(mapped, loc.elevation_ft);
          attachAstronomy(mapped, loc.lat, loc.lon);
          bySlug.set(loc.slug, mapped);
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        if (isExhaustedQuotaError(err)) {
          console.warn('openmeteo: daily/hourly quota exhausted — stopping missing-location retry');
          break;
        }
      }
    }
  }

  // NBM runs after the forecast passes so a quota wall here cannot truncate
  // forecasts, and one-variable batches keep the request count low.
  const nbmTargets = locations.filter((l) => bySlug.has(l.slug));
  if (nbmTargets.length > 0 && !state.quotaExhausted) {
    calls += await fetchAndMergeNbmBatches(nbmTargets, bySlug, errors, state, {
      nbmDelayMs,
      rateLimitDelayMs,
      env,
    });
  }

  const coverage = bySlug.size / Math.max(locations.length, 1);
  console.log(
    `openmeteo: coverage ${bySlug.size}/${locations.length} (${(coverage * 100).toFixed(1)}%)`,
  );

  if (bySlug.size === 0) {
    return { status: 'error', bySlug, error: errors.join('; ') || 'no data', calls };
  }
  // A daily/hourly quota wall means most locations keep stale forecasts. Keep
  // the "stale carry-forward alone is not green" contract: fail the run unless
  // nearly every location still got a fresh forecast (e.g. quota hit during the
  // non-fatal NBM pass).
  if (state.forecastIncomplete && coverage < 0.95) {
    return {
      status: 'error',
      bySlug,
      error: errors.join('; ') || `quota exhausted at ${(coverage * 100).toFixed(1)}% coverage`,
      calls,
    };
  }
  if (errors.length > 0 || coverage < 0.95) {
    return {
      status: 'partial',
      bySlug,
      error: errors.join('; ') || `coverage ${(coverage * 100).toFixed(1)}%`,
      calls,
    };
  }
  return { status: 'ok', bySlug, calls };
}
