import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { fetchOpenMeteoAq, mapOpenMeteoAqCurrent } from '../scripts/fetch/adapters/openmeteo-aq.js';

describe('mapOpenMeteoAqCurrent', () => {
  it('maps us_aqi and pm2_5 fields', () => {
    const mapped = mapOpenMeteoAqCurrent({
      pm2_5: 12.3,
      pm10: 20,
      carbon_monoxide: 100,
      nitrogen_dioxide: 8,
      sulphur_dioxide: 2,
      ozone: 40,
      european_aqi: 25,
      us_aqi: 51,
      time: '2026-07-21T12:00',
    });
    assert.deepEqual(mapped, {
      pm25: 12.3,
      pm10: 20,
      co: 100,
      no2: 8,
      so2: 2,
      o3: 40,
      european_aqi: 25,
      us_aqi: 51,
      time: '2026-07-21T12:00',
    });
  });

  it('returns null for missing current', () => {
    assert.equal(mapOpenMeteoAqCurrent(null), null);
    assert.equal(mapOpenMeteoAqCurrent(undefined), null);
  });
});

describe('fetchOpenMeteoAq with mocked fetch', () => {
  /** @type {typeof globalThis.fetch | undefined} */
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  /** @param {number} n */
  function locs(n) {
    return Array.from({ length: n }, (_, i) => ({
      slug: `loc-${i}`,
      name: `Loc ${i}`,
      lat: 39.7 + i * 0.01,
      lon: -104.9 - i * 0.01,
      region: 'front-range',
      county: 'Denver',
      wfo: 'BOU',
      elevation_ft: 5280,
    }));
  }

  it('maps chunk results into bySlug', async () => {
    globalThis.fetch = async () =>
      /** @type {Response} */ ({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({
          current: {
            pm2_5: 9.1,
            pm10: 15,
            us_aqi: 38,
            european_aqi: 20,
            time: '2026-07-21T13:00',
          },
        }),
      });

    const result = await fetchOpenMeteoAq(locs(1), {
      delayMs: 0,
      retryBackoffMs: 0,
      shortBackoffMs: 0,
      rateLimitDelayMs: 0,
    });
    assert.equal(result.status, 'ok');
    assert.equal(result.bySlug.size, 1);
    const row = result.bySlug.get('loc-0');
    assert.equal(row?.pm25, 9.1);
    assert.equal(row?.us_aqi, 38);
  });

  it('returns partial when some chunks fail', async () => {
    let call = 0;
    globalThis.fetch = async () => {
      call += 1;
      if (call === 1) {
        return /** @type {Response} */ ({
          ok: true,
          status: 200,
          text: async () => '',
          json: async () =>
            Array.from({ length: 40 }, () => ({
              current: { pm2_5: 10, us_aqi: 42, time: '2026-07-21T13:00' },
            })),
        });
      }
      return /** @type {Response} */ ({
        ok: false,
        status: 503,
        text: async () => 'unavailable',
        json: async () => ({}),
      });
    };

    const result = await fetchOpenMeteoAq(locs(41), {
      delayMs: 0,
      retryBackoffMs: 0,
      shortBackoffMs: 0,
      rateLimitDelayMs: 0,
    });
    assert.equal(result.status, 'partial');
    assert.equal(result.bySlug.size, 40);
    assert.ok(result.error);
    // first pass: ok + (fail + immediate retry); missing pass: (fail + immediate retry)
    assert.equal(result.calls, 5);
  });

  it('retries missing slugs and recovers', async () => {
    let call = 0;
    globalThis.fetch = async () => {
      call += 1;
      if (call === 1) {
        return /** @type {Response} */ ({
          ok: false,
          status: 503,
          text: async () => 'unavailable',
          json: async () => ({}),
        });
      }
      return /** @type {Response} */ ({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({
          current: { pm2_5: 8, us_aqi: 33, time: '2026-07-21T13:00' },
        }),
      });
    };

    const result = await fetchOpenMeteoAq(locs(1), {
      delayMs: 0,
      retryBackoffMs: 0,
      shortBackoffMs: 0,
      rateLimitDelayMs: 0,
    });
    assert.equal(result.status, 'ok');
    assert.equal(result.bySlug.size, 1);
    assert.equal(result.bySlug.get('loc-0')?.us_aqi, 33);
    // immediate chunk retry recovers — no missing pass
    assert.equal(result.calls, 2);
  });

  it('immediate chunk retry recovers without waiting for missing pass', async () => {
    let call = 0;
    globalThis.fetch = async () => {
      call += 1;
      if (call === 1) {
        const err = new Error('fetch failed');
        err.cause = { code: 'UND_ERR_CONNECT_TIMEOUT' };
        throw err;
      }
      return /** @type {Response} */ ({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({
          current: { pm2_5: 7, us_aqi: 29, time: '2026-07-21T13:00' },
        }),
      });
    };

    const result = await fetchOpenMeteoAq(locs(1), {
      delayMs: 0,
      retryBackoffMs: 0,
      shortBackoffMs: 0,
      rateLimitDelayMs: 0,
    });
    assert.equal(result.status, 'ok');
    assert.equal(result.bySlug.get('loc-0')?.us_aqi, 29);
    // connect timeout retries at HTTP layer (retries:2) then succeeds — at least 2 attempts
    assert.ok(result.calls >= 1);
    assert.ok(call >= 2);
  });

  it('returns error when all chunks fail', async () => {
    globalThis.fetch = async () =>
      /** @type {Response} */ ({
        ok: false,
        status: 500,
        text: async () => 'boom',
        json: async () => ({}),
      });

    const result = await fetchOpenMeteoAq(locs(2), {
      delayMs: 0,
      retryBackoffMs: 0,
      shortBackoffMs: 0,
      rateLimitDelayMs: 0,
    });
    assert.equal(result.status, 'error');
    assert.equal(result.bySlug.size, 0);
    assert.match(String(result.error), /HTTP 500/);
  });

  it('aborts immediately on a daily quota 429 instead of retrying every chunk', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return /** @type {Response} */ ({
        ok: false,
        status: 429,
        text: async () =>
          '{"reason":"Daily API request limit exceeded. Please try again tomorrow.","error":true}',
        json: async () => ({}),
      });
    };

    // 81 locations = 3 chunks of 40; only the first chunk should be attempted.
    const result = await fetchOpenMeteoAq(locs(81), {
      delayMs: 0,
      retryBackoffMs: 0,
      shortBackoffMs: 0,
      rateLimitDelayMs: 0,
    });
    assert.equal(result.status, 'error');
    assert.equal(result.bySlug.size, 0);
    assert.equal(calls, 1);
    assert.match(String(result.error), /Daily API request limit exceeded/);
  });
});
