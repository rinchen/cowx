#!/usr/bin/env node
/**
 * Colorado Weather fetch orchestrator.
 * Failure point: all critical adapters fail or zero locations written → exit 1.
 * Fallback: partial source failures recorded in meta.json; carry-forward prior forecast on Open-Meteo miss.
 */

import { access, mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sanitizeErrorMessage, logSafe } from '../lib/http.js';
import { runAdapterSafely } from '../lib/adapter-runner.js';
import { buildAstronomy } from '../lib/astronomy.js';
import { buildPollenHealthLinks } from '../lib/pollen-links.js';
import { validateLocationsData } from '../validate-locations.js';
import { pickAqi } from '../../public/js/aqi.js';
import { fetchOpenMeteo } from './adapters/openmeteo.js';
import { fetchOpenMeteoAq } from './adapters/openmeteo-aq.js';
import {
  climatologyIsFresh,
  DEFAULT_MAX_LOCS_PER_RUN,
  fetchOpenMeteoClimatology,
} from './adapters/openmeteo-climatology.js';
import { alertsForLocation, fetchNws } from './adapters/nws.js';
import { fetchCoagmet } from './adapters/coagmet.js';
import { fetchAviation } from './adapters/aviation.js';
import { fetchAirGradient } from './adapters/airgradient.js';
import { fetchAirNow } from './adapters/airnow.js';
import { fetchUsgs } from './adapters/usgs.js';
import { fetchSnotel } from './adapters/snotel.js';
import { fetchCdot } from './adapters/cdot.js';
import { fetchCotrip } from './adapters/cotrip.js';
import { fetchCwop } from './adapters/cwop.js';
import { fetchHms } from './adapters/hms.js';
import { fetchSpcFireWx } from './adapters/spc-firewx.js';
import { fetchNifcFires } from './adapters/nifc-fires.js';
import { fetchBurnRestrictions, mergeFireRestrictions } from './adapters/burn-restrictions.js';
import { fetchSpaceWeather } from './adapters/space-weather.js';
import { fetchColoSmokeOutlook } from './adapters/colo-smoke-outlook.js';
import { fetchFirms } from './adapters/firms.js';
import { fetchCbrfc } from './adapters/cbrfc.js';
import { buildCaicLink } from '../lib/caic-links.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const DATA_DIR = path.join(ROOT, 'public/data');
const LOCATIONS_DIR = path.join(DATA_DIR, 'locations');
const LOCATIONS_PATH = path.join(ROOT, 'scripts/locations/colorado-locations.json');
const ZIPS_SRC = path.join(ROOT, 'scripts/locations/co-zips.json');
const ZIPS_DST = path.join(DATA_DIR, 'co-zips.json');
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Resolve a location JSON path under public/data/locations/ (rejects path escape).
 * @param {string} slug
 * @returns {string}
 */
export function locationPayloadPath(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    throw new Error(`invalid location slug: ${String(slug)}`);
  }
  const resolvedDir = path.resolve(LOCATIONS_DIR);
  const filePath = path.resolve(resolvedDir, `${slug}.json`);
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
  if (!filePath.startsWith(prefix)) {
    throw new Error(`location path escaped data dir for slug: ${slug}`);
  }
  return filePath;
}

/**
 * Keep only webcam_links that pass the same https:// rule as validate-locations.
 * Invalid entries are dropped (not written into payloads).
 * @param {unknown} links
 * @returns {{ name: string, url: string, kind?: string }[]}
 */
export function sanitizeWebcamLinks(links) {
  if (!Array.isArray(links)) return [];
  /** @type {{ name: string, url: string, kind?: string }[]} */
  const out = [];
  for (const link of links) {
    if (!link || typeof link !== 'object') continue;
    const name = /** @type {{ name?: unknown }} */ (link).name;
    const url = /** @type {{ url?: unknown }} */ (link).url;
    if (typeof name !== 'string' || !name.trim()) continue;
    if (typeof url !== 'string' || !/^https:\/\//.test(url)) continue;
    try {
      if (new URL(url).protocol !== 'https:') continue;
    } catch {
      continue;
    }
    /** @type {{ name: string, url: string, kind?: string }} */
    const entry = { name: name.trim(), url };
    const kind = /** @type {{ kind?: unknown }} */ (link).kind;
    if (typeof kind === 'string' && kind) entry.kind = kind;
    out.push(entry);
  }
  return out;
}

/**
 * Keep only snow_report_links that pass the same https:// rule as validate-locations.
 * Invalid entries are dropped (not written into payloads).
 * @param {unknown} links
 * @returns {{ name: string, url: string }[]}
 */
export function sanitizeSnowReportLinks(links) {
  if (!Array.isArray(links)) return [];
  /** @type {{ name: string, url: string }[]} */
  const out = [];
  for (const link of links) {
    if (!link || typeof link !== 'object') continue;
    const name = /** @type {{ name?: unknown }} */ (link).name;
    const url = /** @type {{ url?: unknown }} */ (link).url;
    if (typeof name !== 'string' || !name.trim()) continue;
    if (typeof url !== 'string' || !/^https:\/\//.test(url)) continue;
    try {
      if (new URL(url).protocol !== 'https:') continue;
    } catch {
      continue;
    }
    out.push({ name: name.trim(), url });
  }
  return out;
}

/**
 * @param {string} slug
 * @returns {Promise<object | null>}
 */
async function readPrior(slug) {
  try {
    const raw = await readFile(locationPayloadPath(slug), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * @returns {Promise<void>}
 */
export async function runFetch() {
  const raw = await readFile(LOCATIONS_PATH, 'utf8');
  /** @type {import('../lib/types.js').Location[]} */
  const locations = JSON.parse(raw);
  const catalogErrors = validateLocationsData(locations);
  if (catalogErrors.length) {
    throw new Error(`colorado-locations.json invalid:\n${catalogErrors.slice(0, 20).join('\n')}`);
  }

  await mkdir(LOCATIONS_DIR, { recursive: true });

  /** @type {{ id: string, status: string, fetchedAt: string, error?: string }[]} */
  const sources = [];
  let totalCalls = 0;

  console.log(`fetch: ${locations.length} locations`);

  /**
   * Isolate adapter failures so one throw cannot abort the rest of the job.
   * @template T
   * @param {string} id
   * @param {() => Promise<T>} fn
   * @param {(r: T) => string} [detail]
   * @returns {Promise<T & { status: string, bySlug: Map<string, unknown>, calls?: number, error?: string }>}
   */
  async function runAdapter(id, fn, detail) {
    const result = /** @type {any} */ (await runAdapterSafely(/** @type {any} */ (fn)));
    sources.push(sourceMeta(id, result));
    totalCalls += result.calls ?? 0;
    const extra = detail ? detail(result) : `(${result.bySlug?.size ?? 0} locs)`;
    console.log(`  ${id}: ${result.status}${extra ? ` ${extra}` : ''}`);
    return result;
  }

  const openmeteo = await runAdapter('openmeteo', () => fetchOpenMeteo(locations));
  const openmeteoAq = await runAdapter('openmeteo_aq', () => fetchOpenMeteoAq(locations));
  const climatology = await runAdapter('openmeteo_climatology', () =>
    runClimatologyAdapter(locations),
  );
  const nws = await runAdapter(
    'nws',
    () => fetchNws(),
    () => '',
  );
  const coagmet = await runAdapter('coagmet', () => fetchCoagmet(locations));
  const aviation = await runAdapter('aviation', () => fetchAviation(locations));
  const airgradient = await runAdapter('airgradient', () => fetchAirGradient(locations));
  const airnow = await runAdapter('airnow', () => fetchAirNow(locations));
  const usgs = await runAdapter('usgs', () => fetchUsgs(locations));
  const snotel = await runAdapter('snotel', () => fetchSnotel(locations));
  const cdot = await runAdapter(
    'cdot',
    () => fetchCdot(locations),
    () => '',
  );
  const cotrip = await runAdapter(
    'cotrip',
    () => fetchCotrip(locations),
    (r) =>
      r.coverage
        ? `(stations ${r.coverage.stations ?? 0}, incidents ${r.coverage.incidents ?? 0}, conditions ${r.coverage.roadConditions ?? 0})`
        : '',
  );
  const cwop = await runAdapter(
    'cwop',
    () => fetchCwop(locations),
    () => '',
  );
  const hms = await runAdapter(
    'hms',
    () => fetchHms(locations),
    () => '',
  );
  const spcFireWx = await runAdapter(
    'spc_firewx',
    () => fetchSpcFireWx(locations),
    () => '',
  );
  const nifcFires = await runAdapter(
    'nifc_fires',
    () => fetchNifcFires(locations),
    () => '',
  );
  const burnRestrictions = await runAdapter(
    'burn_restrictions',
    () => fetchBurnRestrictions(locations),
    () => '',
  );
  const spaceWeather = await runAdapter(
    'space_weather',
    () => fetchSpaceWeather(),
    (r) => (r.snapshot ? '(snapshot)' : ''),
  );
  const coloSmokeOutlook = await runAdapter(
    'colo_smoke_outlook',
    () => fetchColoSmokeOutlook(),
    (r) => (r.snapshot ? '(snapshot)' : ''),
  );
  const firms = await runAdapter(
    'firms',
    () => fetchFirms(locations),
    () => '',
  );
  const cbrfc = await runAdapter(
    'cbrfc',
    () => fetchCbrfc(locations),
    (r) => {
      let n = 0;
      for (const v of r.bySlug?.values?.() ?? []) if (v) n += 1;
      return n ? `(${n} locs)` : '';
    },
  );

  const updatedAt = new Date().toISOString();
  const index = [];
  let staleCount = 0;

  /** @type {{ zip: string, lat: number, lon: number, city?: string }[]} */
  let zipPoints = [];
  try {
    zipPoints = JSON.parse(await readFile(ZIPS_SRC, 'utf8'));
  } catch (err) {
    logSafe(
      'warn',
      `fetch: could not load co-zips.json for pollen links — ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /** Prefetch prior payloads once (avoids serial await-per-slug in the merge loop). */
  /** @type {Map<string, object | null>} */
  const priorBySlug = new Map(
    await Promise.all(
      locations.map(
        async (loc) =>
          /** @type {[string, object | null]} */ ([loc.slug, await readPrior(loc.slug)]),
      ),
    ),
  );

  /** @type {{ slug: string, payload: object, indexEntry: object }[]} */
  const pendingWrites = [];
  /** @type {string[]} */
  const mergeSkipSlugs = [];

  for (const loc of locations) {
    try {
      const om = openmeteo.bySlug.get(loc.slug);
      const prior = priorBySlug.get(loc.slug) ?? null;
      let current = om?.current ?? null;
      let hourly = om?.hourly ?? null;
      let daily = om?.daily ?? null;
      let forecastStale = false;
      let astronomy = om?.astronomy ?? null;
      if (!astronomy) {
        try {
          astronomy = buildAstronomy(loc.lat, loc.lon);
        } catch {
          astronomy = prior?.astronomy ?? null;
        }
      }

      if (!current && prior?.current) {
        current = prior.current;
        hourly = prior.hourly ?? null;
        daily = prior.daily ?? null;
        forecastStale = true;
        staleCount += 1;
      }

      const pollenHealth = buildPollenHealthLinks(loc, zipPoints);

      const countyKey = String(loc.county ?? '').toLowerCase();
      let alerts = [];
      try {
        alerts = alertsForLocation(
          loc.lat,
          loc.lon,
          countyKey,
          nws.byCounty ?? new Map(),
          nws.alertsGeoJson ?? { type: 'FeatureCollection', features: [] },
        );
      } catch (err) {
        logSafe(
          'warn',
          `fetch: alertsForLocation failed for ${loc.slug} — ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const afd = nws.afdByWfo?.get(loc.wfo) ?? null;
      const hwo = nws.hwoByWfo?.get(loc.wfo) ?? null;
      const fwf = nws.fwfByWfo?.get(loc.wfo) ?? null;
      const ag = coagmet.bySlug.get(loc.slug) ?? null;
      const av = aviation.bySlug.get(loc.slug) ?? null;
      const agSense = airgradient.bySlug.get(loc.slug) ?? null;
      const an = airnow.bySlug.get(loc.slug) ?? null;
      let omaq = openmeteoAq.bySlug.get(loc.slug) ?? null;
      let aqCarriedForward = false;
      if (!omaq && prior?.openmeteo_aq && typeof prior.openmeteo_aq === 'object') {
        omaq = prior.openmeteo_aq;
        aqCarriedForward = true;
      }
      const openmeteoMissedSlug = !om;
      const providerDelay = forecastStale || aqCarriedForward || openmeteoMissedSlug;
      const gauge = usgs.bySlug.get(loc.slug) ?? null;
      let snow = snotel.bySlug.get(loc.slug) ?? null;
      // A transient AWDB failure (e.g. HTTP 403) must not blank snowpack for every
      // high-elevation location until the next good fetch. Carry the prior reading
      // (with its original fetchedAt) only when the source itself failed.
      if (!snow && snotel.status === 'error' && prior?.snotel && typeof prior.snotel === 'object') {
        snow = { ...prior.snotel, carriedForward: true };
      }
      const cdotRec = cdot.bySlug.get(loc.slug) ?? null;
      const cotripRec = /** @type {{
        rwis?: object | null,
        road_condition?: object | null,
        alerts?: object[],
        incidents?: object[],
        planned_events?: object[],
      } | null} */ (cotrip.bySlug.get(loc.slug) ?? null);
      const baseRoads =
        cdotRec?.cdot_roads && typeof cdotRec.cdot_roads === 'object' ? cdotRec.cdot_roads : {};
      const cotripAlerts = Array.isArray(cotripRec?.alerts) ? cotripRec.alerts : [];
      const cdot_roads = {
        ...baseRoads,
        rwis: cotripRec?.rwis ?? null,
        road_condition: cotripRec?.road_condition ?? null,
        // Prefer keyed COtrip traveler events when present; keep ArcGIS alerts as fallback.
        alerts: cotripAlerts.length ? cotripAlerts : (baseRoads.alerts ?? []),
        incidents: cotripRec?.incidents ?? [],
        planned_events: cotripRec?.planned_events ?? [],
      };
      const cwopRec = cwop.bySlug.get(loc.slug) ?? null;
      const pwsRec = cwop.pwsBySlug?.get(loc.slug) ?? null;
      const hmsRec = hms.bySlug.get(loc.slug) ?? null;
      const fireWeather = spcFireWx.bySlug.get(loc.slug) ?? null;
      const nearbyFires = nifcFires.bySlug.get(loc.slug) ?? null;
      const nearbyFirms = firms.bySlug.get(loc.slug) ?? null;
      const fireRestrictions = mergeFireRestrictions(
        burnRestrictions.bySlug.get(loc.slug),
        prior,
        Boolean(burnRestrictions.scrapeOk),
      );
      const cbrfcRec = cbrfc.bySlug.get(loc.slug) ?? null;
      const webcamLinks = sanitizeWebcamLinks(loc.webcam_links);
      const snowReportLinks = sanitizeSnowReportLinks(loc.snow_report_links);
      const caicLink = buildCaicLink(loc);

      const climatologyRec =
        climatology.bySlug.get(loc.slug) ??
        (prior?.climatology && typeof prior.climatology === 'object' ? prior.climatology : null);

      const payload = {
        slug: loc.slug,
        name: loc.name,
        lat: loc.lat,
        lon: loc.lon,
        region: loc.region,
        county: loc.county,
        wfo: loc.wfo,
        elevation_ft: loc.elevation_ft,
        icao: loc.icao ?? null,
        updatedAt,
        forecastStale,
        providerDelay,
        providerDelayAt: providerDelay ? updatedAt : null,
        current,
        hourly,
        daily,
        astronomy,
        climatology: climatologyRec,
        alerts,
        afd,
        hwo,
        fwf,
        coagmet: ag,
        aviation: av,
        airgradient: agSense,
        airnow: an,
        openmeteo_aq: omaq,
        usgs: gauge,
        snotel: snow,
        cdot_camera: cdotRec?.camera ?? null,
        cdot_rwis: cotripRec?.rwis ?? null,
        cdot_roads,
        cwop: cwopRec,
        pws: pwsRec,
        hms_smoke: hmsRec,
        fire_weather: fireWeather,
        nearby_fires: nearbyFires,
        nearby_firms: nearbyFirms,
        fire_restrictions: fireRestrictions,
        cbrfc: cbrfcRec,
        rf_comms: om?.rf_comms ?? prior?.rf_comms ?? null,
        links: {
          nws_forecast: `https://forecast.weather.gov/MapClick.php?lat=${loc.lat}&lon=${loc.lon}`,
          pws: loc.pws_id
            ? `https://www.wunderground.com/dashboard/pws/${encodeURIComponent(loc.pws_id)}`
            : null,
          pollen: pollenHealth.pollen,
          pollen_zip: pollenHealth.pollen_zip,
          pollen_city: pollenHealth.pollen_city,
          nab_links: pollenHealth.nab_links,
          airgradient: 'https://www.airgradient.com/',
          airnow: 'https://www.airnow.gov/',
          coagmet: ag?.url ?? 'https://coagmet.colostate.edu/',
          aviation: av?.url ?? 'https://aviationweather.gov/',
          rainviewer: 'https://www.rainviewer.com/map.html',
          usgs: gauge?.url ?? 'https://waterdata.usgs.gov/nwis/rt',
          snotel: snow?.url ?? 'https://www.nrcs.usda.gov/wps/portal/wcc/home/',
          cotrip: 'https://maps.cotrip.org/',
          cbrfc: cbrfcRec?.pointUrl ?? cbrfcRec?.sourceUrl ?? 'https://www.cbrfc.noaa.gov/',
          firms: 'https://firms.modaps.eosdis.nasa.gov/',
          caic: caicLink,
          webcam_links: webcamLinks,
          snow_report_links: snowReportLinks,
        },
      };

      pendingWrites.push({
        slug: loc.slug,
        payload,
        indexEntry: {
          slug: loc.slug,
          name: loc.name,
          lat: loc.lat,
          lon: loc.lon,
          region: loc.region,
          county: loc.county,
          elevation_ft: loc.elevation_ft,
          temp_f: current?.temp_f ?? null,
          condition: current?.condition ?? null,
          humidity: current?.humidity ?? null,
          wind_speed_mph: current?.wind_speed_mph ?? null,
          uv_index: current?.uv_index ?? null,
          aqi: pickAqi({
            airnow: an,
            airgradient: agSense,
            openmeteo_aq: omaq,
          }).aqi,
          nws_alert: alerts.length > 0,
          forecast_stale: forecastStale,
          provider_delay: providerDelay,
          updated_at: updatedAt,
        },
      });
    } catch (err) {
      mergeSkipSlugs.push(loc.slug);
      logSafe(
        'warn',
        `fetch: skipped location ${loc.slug} — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (pendingWrites.length < locations.length * 0.5) {
    throw new Error(
      `Too few location payloads built (${pendingWrites.length}/${locations.length}); refusing partial write`,
    );
  }

  for (const row of pendingWrites) {
    await writeFile(locationPayloadPath(row.slug), JSON.stringify(row.payload), 'utf8');
    index.push(row.indexEntry);
  }

  if (index.length !== pendingWrites.length) {
    throw new Error(`Index/write mismatch: index=${index.length} pending=${pendingWrites.length}`);
  }

  await writeFile(
    path.join(DATA_DIR, 'index.json'),
    JSON.stringify({ updated_at: updatedAt, locations: index }),
    'utf8',
  );
  await writeFile(
    path.join(DATA_DIR, 'alerts.geojson'),
    JSON.stringify(nws.alertsGeoJson ?? { type: 'FeatureCollection', features: [] }),
    'utf8',
  );

  await writeFile(
    path.join(DATA_DIR, 'cdot-cameras.geojson'),
    JSON.stringify(cdot.camerasGeoJson ?? { type: 'FeatureCollection', features: [] }),
    'utf8',
  );

  await writeFile(
    path.join(DATA_DIR, 'cdot-alerts.geojson'),
    JSON.stringify(
      cotrip.alertsGeoJson?.features?.length
        ? cotrip.alertsGeoJson
        : (cdot.alertsGeoJson ?? { type: 'FeatureCollection', features: [] }),
    ),
    'utf8',
  );

  await writeFile(
    path.join(DATA_DIR, 'cwop.geojson'),
    JSON.stringify(cwop.geojson ?? { type: 'FeatureCollection', features: [] }),
    'utf8',
  );

  await writeFile(
    path.join(DATA_DIR, 'hms-smoke.geojson'),
    JSON.stringify(hms.smokeGeoJson ?? { type: 'FeatureCollection', features: [] }),
    'utf8',
  );

  await writeFile(
    path.join(DATA_DIR, 'spc-firewx.geojson'),
    JSON.stringify(spcFireWx.fireWxGeoJson ?? { type: 'FeatureCollection', features: [] }),
    'utf8',
  );

  await writeFile(
    path.join(DATA_DIR, 'firms-fires.geojson'),
    JSON.stringify(firms.firmsGeoJson ?? { type: 'FeatureCollection', features: [] }),
    'utf8',
  );

  let spaceWeatherSnapshot = spaceWeather.snapshot ?? null;
  if (!spaceWeatherSnapshot) {
    try {
      const priorSw = JSON.parse(await readFile(path.join(DATA_DIR, 'space-weather.json'), 'utf8'));
      if (priorSw && typeof priorSw === 'object') {
        spaceWeatherSnapshot = { ...priorSw, carriedForward: true };
        const swMeta = sources.find((s) => s.id === 'space_weather');
        if (swMeta) {
          swMeta.status = 'partial';
          swMeta.error = sanitizeErrorMessage(
            [swMeta.error, 'carried forward prior space-weather.json'].filter(Boolean).join('; '),
          );
        }
      }
    } catch {
      /* no prior snapshot */
    }
  }
  if (spaceWeatherSnapshot) {
    if (!spaceWeatherSnapshot.generatedAt) spaceWeatherSnapshot.generatedAt = updatedAt;
    await writeFile(
      path.join(DATA_DIR, 'space-weather.json'),
      `${JSON.stringify(spaceWeatherSnapshot, null, 2)}\n`,
      'utf8',
    );
  }

  let coloSmokeSnapshot = coloSmokeOutlook.snapshot ?? null;
  if (!coloSmokeSnapshot) {
    try {
      const priorSmoke = JSON.parse(
        await readFile(path.join(DATA_DIR, 'colo-smoke-outlook.json'), 'utf8'),
      );
      if (priorSmoke && typeof priorSmoke === 'object') {
        coloSmokeSnapshot = { ...priorSmoke, carriedForward: true };
        const smokeMeta = sources.find((s) => s.id === 'colo_smoke_outlook');
        if (smokeMeta) {
          smokeMeta.status = 'partial';
          smokeMeta.error = sanitizeErrorMessage(
            [smokeMeta.error, 'carried forward prior colo-smoke-outlook.json']
              .filter(Boolean)
              .join('; '),
          );
        }
      }
    } catch {
      /* no prior snapshot */
    }
  }
  if (coloSmokeSnapshot) {
    if (!coloSmokeSnapshot.generatedAt) coloSmokeSnapshot.generatedAt = updatedAt;
    await writeFile(
      path.join(DATA_DIR, 'colo-smoke-outlook.json'),
      `${JSON.stringify(coloSmokeSnapshot, null, 2)}\n`,
      'utf8',
    );
  }

  try {
    await copyFile(ZIPS_SRC, ZIPS_DST);
  } catch (err) {
    logSafe(
      'warn',
      `fetch: could not copy co-zips.json — ${err instanceof Error ? err.message : String(err)}`,
    );
    try {
      await access(ZIPS_DST);
      console.warn('fetch: keeping prior public/data/co-zips.json');
    } catch {
      await writeFile(ZIPS_DST, '[]', 'utf8');
      console.warn('fetch: wrote empty co-zips.json fallback (no prior file)');
    }
  }

  const criticalOk = criticalSourcesOk(openmeteo);

  const minCalls = 10;
  const maxCalls = locations.length * 50;
  if (totalCalls < minCalls || totalCalls > maxCalls) {
    console.warn(
      `fetch: apiCalls ${totalCalls} outside expected band (${minCalls}–${maxCalls} for ${locations.length} locations)`,
    );
  }

  const meta = {
    generatedAt: updatedAt,
    version: '1.2.0',
    sources,
    locationCount: index.length,
    apiCalls: totalCalls,
    forecastStaleCount: staleCount,
    openmeteoCoverage: openmeteo.bySlug.size,
    ...(mergeSkipSlugs.length
      ? {
          mergeSkipCount: mergeSkipSlugs.length,
          mergeSkipSample: mergeSkipSlugs.slice(0, 20),
        }
      : {}),
  };
  await writeFile(path.join(DATA_DIR, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');

  console.log(
    `fetch: wrote ${index.length} locations, ${totalCalls} API calls, ${staleCount} stale forecasts`,
  );

  if (!criticalOk || index.length === 0) {
    throw new Error('Critical weather sources failed or no locations written');
  }
}

/**
 * Monthly (or cold-start) ERA5 climatology refresh; skips when all locations are fresh.
 * @param {import('../lib/types.js').Location[]} locations
 */
async function runClimatologyAdapter(locations) {
  if (process.env.SKIP_CLIMATOLOGY === '1') {
    return { status: 'skipped', bySlug: new Map(), calls: 0 };
  }

  const force = process.env.FORCE_CLIMATOLOGY === '1';
  const maxLocs = force
    ? Number(process.env.CLIMATOLOGY_MAX_LOCS || locations.length) || locations.length
    : Number(process.env.CLIMATOLOGY_MAX_LOCS || DEFAULT_MAX_LOCS_PER_RUN) ||
      DEFAULT_MAX_LOCS_PER_RUN;

  /** @type {import('../lib/types.js').Location[]} */
  const stale = [];
  const priors = await Promise.all(locations.map((loc) => readPrior(loc.slug)));
  for (let i = 0; i < locations.length; i += 1) {
    const prior = priors[i];
    if (force || !climatologyIsFresh(prior?.climatology)) {
      stale.push(locations[i]);
    }
  }

  if (!stale.length) {
    console.log('openmeteo-climatology: all locations fresh — skipping');
    return { status: 'skipped', bySlug: new Map(), calls: 0 };
  }

  console.log(
    `openmeteo-climatology: refreshing ${Math.min(stale.length, maxLocs)}/${stale.length} stale locations`,
  );
  return fetchOpenMeteoClimatology(stale, { maxLocs });
}

/**
 * Open-Meteo must return usable coverage for the fetch job to succeed.
 * Carry-forward stale forecasts alone must not keep the job green.
 * @param {{ status?: string }} openmeteo
 * @returns {boolean}
 */
export function criticalSourcesOk(openmeteo) {
  return openmeteo?.status === 'ok' || openmeteo?.status === 'partial';
}

/**
 * @param {string} id
 * @param {{ status: string, error?: string }} result
 */
function sourceMeta(id, result) {
  return {
    id,
    status: result.status,
    fetchedAt: new Date().toISOString(),
    ...(result.error ? { error: sanitizeErrorMessage(result.error).slice(0, 500) } : {}),
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  runFetch().catch((err) => {
    logSafe('error', 'fetch failed:', err);
    process.exitCode = 1;
  });
}
