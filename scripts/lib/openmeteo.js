/**
 * Open-Meteo endpoint configuration.
 *
 * The free tier needs no key. A paid subscription issues a key for the
 * `customer-` prefixed hosts (same paths/params). When `OPENMETEO_API_KEY` is
 * set we switch hosts and append `apikey=`, which also lifts the free-tier
 * daily cap. Never log the key: `sanitizeUrlForError` / `sanitizeErrorMessage`
 * in `http.js` already redact `apikey`.
 *
 * Failure point: none (pure string helpers).
 * Fallback: no key → free hosts.
 */

/** Free-tier host per API surface used by the fetch pipeline. */
const FREE_HOSTS = {
  forecast: 'https://api.open-meteo.com',
  airQuality: 'https://air-quality-api.open-meteo.com',
  archive: 'https://archive-api.open-meteo.com',
};

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function openMeteoApiKey(env = process.env) {
  return String(env?.OPENMETEO_API_KEY ?? '').trim();
}

/**
 * Base URL for an Open-Meteo surface, pointed at the customer endpoint when a
 * subscription key is configured.
 * @param {'forecast' | 'airQuality' | 'archive'} service
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function openMeteoBaseUrl(service, env = process.env) {
  const free = FREE_HOSTS[service];
  if (!free) throw new Error(`unknown Open-Meteo service: ${String(service)}`);
  if (!openMeteoApiKey(env)) return free;
  // api.open-meteo.com → customer-api.open-meteo.com
  return free.replace('://', '://customer-');
}

/**
 * Append the subscription key to a fully built URL. No-op on the free tier.
 * @param {string} url
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function withOpenMeteoKey(url, env = process.env) {
  const key = openMeteoApiKey(env);
  if (!key) return url;
  return `${url}${url.includes('?') ? '&' : '?'}apikey=${encodeURIComponent(key)}`;
}
