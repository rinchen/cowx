import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeCountyKey,
  parseFireRestrictionKml,
  parseRestrictionStatusText,
  buildRestrictionForLocation,
  fetchBurnRestrictions,
  fetchFireRestrictionKml,
  mergeFireRestrictions,
} from '../scripts/fetch/adapters/burn-restrictions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const linksPath = path.join(__dirname, '../scripts/locations/co-fire-restriction-links.json');
const fixturePath = path.join(__dirname, 'fixtures/dhsem-fire-restrictions.kml');

/** @returns {Promise<void>} */
const noSleep = async () => {};

/**
 * @param {number} status
 * @param {string} [body]
 * @param {Record<string, string>} [headerMap]
 */
function mockResponse(status, body = '', headerMap = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headerMap[String(name).toLowerCase()] ?? null;
      },
    },
    async text() {
      return body;
    },
  };
}

describe('burn restrictions helpers', () => {
  it('normalizes county keys', () => {
    assert.equal(normalizeCountyKey('Adams County'), 'adams');
    assert.equal(normalizeCountyKey('Clear Creek'), 'clear creek');
    assert.equal(normalizeCountyKey('BOULDER COUNTY & CITY'), 'boulder');
  });

  it('maps DHSEM description variants to statuses', () => {
    assert.equal(parseRestrictionStatusText('No Fire Restrictions Reported'), 'none_reported');
    assert.equal(parseRestrictionStatusText('No restrictions reported'), 'none_reported');
    assert.equal(parseRestrictionStatusText('No Fire restrictions in reported'), 'none_reported');
    assert.equal(
      parseRestrictionStatusText('No Fire Restrictions Reported | Automatic on Red Flag Days'),
      'none_reported',
    );
    assert.equal(parseRestrictionStatusText('Fire Restrictions Reported'), 'restriction_reported');
    assert.equal(
      parseRestrictionStatusText('Red Flag Warning = Automatic Fire Restrictions'),
      null,
    );
  });

  it('parses the DHSEM KML into county status map', async () => {
    const kml = await readFile(fixturePath, 'utf8');
    const map = parseFireRestrictionKml(kml);
    assert.equal(map.get('adams'), 'none_reported');
    assert.equal(map.get('alamosa'), 'restriction_reported');
    assert.equal(map.get('bent'), 'none_reported');
    assert.equal(map.get('boulder'), 'restriction_reported');
    assert.equal(map.get('chaffee'), 'none_reported');
    assert.equal(map.get('costilla'), 'none_reported');
    assert.equal(map.get('denver'), 'restriction_reported');
  });

  it('builds unknown status with county link when not in map', () => {
    const payload = buildRestrictionForLocation(
      {
        slug: 'denver',
        county: 'Denver',
        lat: 39.7,
        lon: -105,
        name: 'Denver',
        region: 'x',
        wfo: 'BOU',
        elevation_ft: 5000,
      },
      new Map(),
      {
        counties: { Denver: 'https://example.com/denver' },
        statewide: [{ name: 'DFPC', url: 'https://example.com/dfpc' }],
      },
      null,
    );
    assert.equal(payload.status, 'unknown');
    assert.equal(payload.countyUrl, 'https://example.com/denver');
    assert.equal(payload.statewideUrls.length, 1);
    assert.match(payload.disclaimer, /Verify/i);
  });

  it('fetchBurnRestrictions uses fixture KML and curated links', async () => {
    const kml = await readFile(fixturePath, 'utf8');
    const result = await fetchBurnRestrictions(
      [
        {
          slug: 'brighton',
          name: 'Brighton',
          lat: 39.9,
          lon: -104.8,
          region: 'Front Range',
          county: 'Adams',
          wfo: 'BOU',
          elevation_ft: 5000,
        },
        {
          slug: 'las-animas',
          name: 'Las Animas',
          lat: 38.0,
          lon: -103.2,
          region: 'Plains',
          county: 'Bent',
          wfo: 'PUB',
          elevation_ft: 4000,
        },
      ],
      { fetchKml: async () => kml, linksPath },
    );
    assert.equal(result.status, 'ok');
    assert.equal(result.scrapeOk, true);
    assert.equal(result.bySlug.get('brighton')?.status, 'none_reported');
    assert.equal(result.bySlug.get('las-animas')?.status, 'none_reported');
    assert.ok(result.bySlug.get('brighton')?.countyUrl);
    assert.ok(result.bySlug.get('brighton')?.statewideUrls?.length >= 1);
  });

  it('retries the KML fetch on 429 then succeeds', async () => {
    const kml = await readFile(fixturePath, 'utf8');
    let attempts = 0;
    const fetched = await fetchFireRestrictionKml({
      sleepFn: noSleep,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          return mockResponse(429, 'rate limited', { 'retry-after': '1' });
        }
        return mockResponse(200, kml);
      },
    });
    assert.equal(attempts, 2);
    assert.equal(fetched.calls, 2);
    assert.match(fetched.kml, /ADAMS/i);

    const result = await fetchBurnRestrictions(
      [
        {
          slug: 'brighton',
          name: 'Brighton',
          lat: 39.9,
          lon: -104.8,
          region: 'Front Range',
          county: 'Adams',
          wfo: 'BOU',
          elevation_ft: 5000,
        },
      ],
      {
        linksPath,
        sleepFn: noSleep,
        fetchImpl: (() => {
          let n = 0;
          return async () => {
            n += 1;
            if (n === 1) return mockResponse(429, 'rate limited');
            return mockResponse(200, kml);
          };
        })(),
      },
    );
    assert.equal(result.scrapeOk, true);
    assert.equal(result.status, 'ok');
    assert.equal(result.calls, 2);
    assert.equal(result.bySlug.get('brighton')?.status, 'none_reported');
  });

  it('marks scrapeOk false when all KML attempts fail', async () => {
    const result = await fetchBurnRestrictions(
      [
        {
          slug: 'brighton',
          name: 'Brighton',
          lat: 39.9,
          lon: -104.8,
          region: 'Front Range',
          county: 'Adams',
          wfo: 'BOU',
          elevation_ft: 5000,
        },
      ],
      {
        linksPath,
        sleepFn: noSleep,
        fetchImpl: async () => mockResponse(429, 'rate limited'),
      },
    );
    assert.equal(result.scrapeOk, false);
    assert.equal(result.status, 'partial');
    assert.equal(result.calls, 3);
    assert.match(String(result.error), /HTTP 429/);
    assert.equal(result.bySlug.get('brighton')?.status, 'unknown');
    assert.ok(result.bySlug.get('brighton')?.countyUrl);
  });

  it('mergeFireRestrictions carries recent prior status when scrape fails', () => {
    const now = Date.parse('2026-12-02T12:00:00.000Z');
    const fresh = {
      county: 'Adams',
      status: 'unknown',
      redFlagNote: true,
      countyUrl: 'https://example.com/adams-new',
      statewideUrls: [{ name: 'DFPC', url: 'https://example.com/dfpc' }],
      updatedAt: null,
      disclaimer: 'Verify',
    };
    const prior = {
      fire_restrictions: {
        county: 'Adams',
        status: 'restriction_reported',
        countyUrl: 'https://example.com/adams-old',
        updatedAt: '2026-12-02T06:53:00.000Z',
      },
    };

    const merged = mergeFireRestrictions(fresh, prior, false, now);
    assert.equal(merged.status, 'restriction_reported');
    assert.equal(merged.updatedAt, '2026-12-02T06:53:00.000Z');
    assert.equal(merged.countyUrl, 'https://example.com/adams-new');

    const trusted = mergeFireRestrictions(fresh, prior, true, now);
    assert.equal(trusted.status, 'unknown');
    assert.equal(trusted.updatedAt, null);

    const noPrior = mergeFireRestrictions(fresh, null, false, now);
    assert.equal(noPrior.status, 'unknown');
  });

  it('mergeFireRestrictions drops carry-forward older than 24 hours', () => {
    const now = Date.parse('2026-12-02T12:00:00.000Z');
    const fresh = {
      county: 'Adams',
      status: 'unknown',
      redFlagNote: true,
      countyUrl: 'https://example.com/adams-new',
      statewideUrls: [],
      updatedAt: null,
      disclaimer: 'Verify',
    };
    const stalePrior = {
      fire_restrictions: {
        county: 'Adams',
        status: 'none_reported',
        updatedAt: '2026-11-30T12:00:00.000Z',
      },
    };
    const merged = mergeFireRestrictions(fresh, stalePrior, false, now);
    assert.equal(merged.status, 'unknown');
    assert.equal(merged.updatedAt, null);

    const missingTimestamp = {
      fire_restrictions: { county: 'Adams', status: 'none_reported' },
    };
    assert.equal(mergeFireRestrictions(fresh, missingTimestamp, false, now).status, 'unknown');
  });
});
