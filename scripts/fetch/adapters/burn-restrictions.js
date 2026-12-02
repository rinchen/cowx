/**
 * Colorado burn / fire restriction status + curated verification links.
 * Failure point: fire-restriction KML fetch/parse failure.
 * Fallback: status unknown + curated county/statewide links; never invent Stage 1/2.
 *
 * Source: the Colorado DHSEM county fire-restriction map that DFPC embeds at
 * https://dfpc.colorado.gov/firerestriction. Google My Maps exposes the same
 * live layer as KML. The old coemergency.com HTML page now redirects to a
 * parked domain, so it can no longer be parsed.
 *
 * Note (2026-07): No single licensed statewide Stage 1/2 JSON exists on
 * data.colorado.gov. Restrictions are issued per county sheriff / land manager;
 * the DHSEM KML + curated county URLs remain the practical feed.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchWithTimeout, sleep, NWS_USER_AGENT } from '../../lib/http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LINKS_PATH = path.resolve(__dirname, '../../locations/co-fire-restriction-links.json');

/** DHSEM "Colorado County Fire Restrictions" layer embedded on DFPC's page. */
const KML_URL =
  'https://www.google.com/maps/d/kml?mid=1cEAhNHqp82AXABF8qU7k6sRFI4392V0e&forcekml=1';

const DISCLAIMER = 'Verify with local sheriff / land manager before burning or campfires.';

/** Never surface a carried-forward status older than this; show unknown instead. */
const MAX_CARRY_FORWARD_MS = 24 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [2_000, 5_000];
const RETRY_AFTER_CAP_MS = 30_000;

/**
 * @typedef {'restriction_reported' | 'none_reported' | 'unknown'} RestrictionStatus
 */

/**
 * Normalize county name for map lookup.
 * @param {unknown} name
 * @returns {string}
 */
export function normalizeCountyKey(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+county\b/g, '')
    .replace(/\s+&\s+city\b/g, '')
    .replace(/\s+and\s+city\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Decode the XML entities that appear in My Maps KML.
 * @param {unknown} value
 * @returns {string}
 */
function decodeXmlEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function stripMarkup(value) {
  return decodeXmlEntities(
    String(value ?? '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Map a DHSEM description to a restriction status.
 * Handles "No restrictions reported", "No Fire restrictions in reported",
 * "No Fire Restrictions Reported | Automatic on Red Flag Days", and
 * "Fire Restrictions Reported".
 * @param {string} text
 * @returns {RestrictionStatus | null}
 */
export function parseRestrictionStatusText(text) {
  const value = String(text ?? '');
  if (/\bno\b[^\n.]{0,60}\brestrictions?\b/i.test(value)) return 'none_reported';
  if (/\brestrictions?\s+(?:in\s+)?reported\b/i.test(value)) return 'restriction_reported';
  return null;
}

/**
 * Parse the DHSEM KML into county → status.
 * @param {string} kml
 * @returns {Map<string, RestrictionStatus>}
 */
export function parseFireRestrictionKml(kml) {
  /** @type {Map<string, RestrictionStatus>} */
  const map = new Map();
  const raw = String(kml ?? '');
  const placemarks = raw.match(/<Placemark\b[^>]*>[\s\S]*?<\/Placemark>/gi) ?? [];

  for (const block of placemarks) {
    const nameMatch = block.match(/<name[^>]*>([\s\S]*?)<\/name>/i);
    const dataMatch = block.match(
      /<Data\s+name=["']description["'][^>]*>\s*<value>([\s\S]*?)<\/value>/i,
    );
    const descMatch = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i);
    const description = stripMarkup(dataMatch?.[1] ?? descMatch?.[1] ?? '');

    let county = stripMarkup(nameMatch?.[1] ?? '');
    if (!county) {
      const geo = description.match(/Geographic Name:\s*([^\n]+)/i);
      county = geo ? geo[1].replace(/,\s*Colorado.*$/i, '').replace(/\s+County$/i, '') : '';
    }
    county = county.replace(/\s+County(?:\s*&\s*City)?$/i, '').trim();
    if (!county) continue;

    const status = parseRestrictionStatusText(description);
    if (!status) continue;
    map.set(normalizeCountyKey(county), status);
  }

  return map;
}

/**
 * @param {string} [linksPath]
 * @returns {Promise<{ counties: Record<string, string>, statewide: { name: string, url: string }[] }>}
 */
export async function loadRestrictionLinks(linksPath = LINKS_PATH) {
  const raw = await readFile(linksPath, 'utf8');
  const data = JSON.parse(raw);
  return {
    counties: data.counties && typeof data.counties === 'object' ? data.counties : {},
    statewide: Array.isArray(data.statewide) ? data.statewide : [],
  };
}

/**
 * Build per-location fire_restrictions payload.
 * @param {import('../../lib/types.js').Location} loc
 * @param {Map<string, RestrictionStatus>} statusByCounty
 * @param {{ counties: Record<string, string>, statewide: { name: string, url: string }[] }} links
 * @param {string | null} updatedAt
 */
export function buildRestrictionForLocation(loc, statusByCounty, links, updatedAt) {
  const county = String(loc.county ?? '');
  const key = normalizeCountyKey(county);
  const status = statusByCounty.get(key) ?? 'unknown';
  const countyUrl = links.counties[county] ?? links.counties[key] ?? null;

  // Also try title-case key from counties object
  let resolvedUrl = countyUrl;
  if (!resolvedUrl) {
    for (const [name, url] of Object.entries(links.counties)) {
      if (normalizeCountyKey(name) === key) {
        resolvedUrl = url;
        break;
      }
    }
  }

  return {
    county,
    status,
    redFlagNote: true,
    countyUrl: resolvedUrl,
    statewideUrls: links.statewide,
    updatedAt,
    disclaimer: DISCLAIMER,
  };
}

/**
 * Return the prior status only when its timestamp is recent enough to trust.
 * @param {object | null | undefined} priorFr
 * @param {number} now
 * @returns {{ status: RestrictionStatus, updatedAt: string } | null}
 */
function freshCarryForward(priorFr, now) {
  if (!priorFr || typeof priorFr !== 'object') return null;
  const status = priorFr.status;
  if (status !== 'restriction_reported' && status !== 'none_reported') return null;
  const updatedAt = priorFr.updatedAt ?? null;
  const updatedMs = Date.parse(String(updatedAt ?? ''));
  if (!Number.isFinite(updatedMs)) return null;
  const age = now - updatedMs;
  if (age < -FUTURE_SKEW_MS || age > MAX_CARRY_FORWARD_MS) return null;
  return { status, updatedAt: String(updatedAt) };
}

/**
 * When the KML scrape fails, keep curated links from the fresh payload but
 * carry forward the last known-good county status (and its updatedAt) only
 * while it is younger than MAX_CARRY_FORWARD_MS. Older statuses fall back to
 * `unknown` so the UI cannot show a stale "none reported" indefinitely.
 * @param {object | null | undefined} fresh
 * @param {object | null | undefined} prior
 * @param {boolean} scrapeOk
 * @param {number} [now]
 * @returns {object | null}
 */
export function mergeFireRestrictions(fresh, prior, scrapeOk, now = Date.now()) {
  if (!fresh || typeof fresh !== 'object') {
    const priorFr = prior?.fire_restrictions;
    const carried = freshCarryForward(priorFr, now);
    return carried && priorFr ? { ...priorFr, ...carried } : null;
  }
  if (scrapeOk) return fresh;

  const carried = freshCarryForward(prior?.fire_restrictions, now);
  if (carried) return { ...fresh, ...carried };
  return fresh;
}

/**
 * @param {Headers | undefined} headers
 * @param {number} attemptIndex zero-based index of the attempt that just failed
 * @returns {number}
 */
function retryDelayMs(headers, attemptIndex) {
  const raw = headers?.get?.('retry-after');
  if (raw != null && raw !== '') {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, RETRY_AFTER_CAP_MS);
    }
  }
  return BACKOFF_MS[Math.min(attemptIndex, BACKOFF_MS.length - 1)];
}

/**
 * Fetch the DHSEM fire-restriction KML with retries on 429/5xx and network errors.
 * On failure, the thrown Error has a numeric `calls` property for meta accounting.
 * @param {{
 *   fetchImpl?: typeof fetchWithTimeout,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   timeoutMs?: number,
 * }} [opts]
 * @returns {Promise<{ kml: string, calls: number }>}
 */
export async function fetchFireRestrictionKml(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetchWithTimeout;
  const sleepFn = opts.sleepFn ?? sleep;
  const timeoutMs = opts.timeoutMs ?? 45_000;
  let calls = 0;
  /** @type {Error | null} */
  let lastError = null;

  /**
   * @param {Error} err
   * @returns {never}
   */
  function fail(err) {
    Object.assign(err, { calls });
    throw err;
  }

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetchImpl(KML_URL, {
        timeoutMs,
        headers: { 'User-Agent': NWS_USER_AGENT },
      });
      calls += 1;
      if (res.ok) {
        return { kml: await res.text(), calls };
      }
      lastError = new Error(`HTTP ${res.status} for DHSEM fire restrictions map`);
      if (!RETRYABLE_STATUS.has(res.status) || attempt === MAX_ATTEMPTS - 1) {
        fail(lastError);
      }
      await sleepFn(retryDelayMs(res.headers, attempt));
      continue;
    } catch (err) {
      // HTTP path already decided not to retry — rethrow as-is (calls attached).
      if (err === lastError) throw err;

      // Network / abort — count the attempt and retry when attempts remain.
      calls += 1;
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === MAX_ATTEMPTS - 1) fail(lastError);
      await sleepFn(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
    }
  }

  fail(lastError ?? new Error('DHSEM fire restrictions map unavailable'));
}

/**
 * @param {import('../../lib/types.js').Location[]} locations
 * @param {{
 *   fetchKml?: () => Promise<string>,
 *   fetchImpl?: typeof fetchWithTimeout,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   linksPath?: string,
 * }} [opts]
 */
export async function fetchBurnRestrictions(locations, opts = {}) {
  /** @type {Map<string, object>} */
  const bySlug = new Map();
  let calls = 0;
  const errors = [];

  let links;
  try {
    links = await loadRestrictionLinks(opts.linksPath);
  } catch (err) {
    links = { counties: {}, statewide: [] };
    errors.push(`links: ${err instanceof Error ? err.message : String(err)}`);
  }

  /** @type {Map<string, RestrictionStatus>} */
  let statusByCounty = new Map();
  /** @type {string | null} */
  let updatedAt = null;
  let scrapeOk = false;

  try {
    let kml;
    if (opts.fetchKml) {
      kml = await opts.fetchKml();
    } else {
      const fetched = await fetchFireRestrictionKml({
        fetchImpl: opts.fetchImpl,
        sleepFn: opts.sleepFn,
      });
      kml = fetched.kml;
      calls += fetched.calls;
    }
    statusByCounty = parseFireRestrictionKml(kml);
    if (statusByCounty.size > 0) {
      scrapeOk = true;
      updatedAt = new Date().toISOString();
    } else {
      errors.push('DHSEM KML parse returned no counties');
    }
  } catch (err) {
    if (err && typeof err === 'object' && typeof err.calls === 'number') {
      calls += err.calls;
    }
    errors.push(err instanceof Error ? err.message : String(err));
  }

  for (const loc of locations) {
    bySlug.set(loc.slug, buildRestrictionForLocation(loc, statusByCounty, links, updatedAt));
  }

  if (!scrapeOk && Object.keys(links.counties).length === 0 && links.statewide.length === 0) {
    return {
      status: 'error',
      scrapeOk: false,
      bySlug,
      calls,
      error: (errors.join('; ') || 'Burn restriction data unavailable').slice(0, 500),
    };
  }

  return {
    status: scrapeOk ? (errors.length ? 'partial' : 'ok') : 'partial',
    scrapeOk,
    bySlug,
    calls,
    ...(errors.length ? { error: errors.join('; ').slice(0, 500) } : {}),
  };
}
