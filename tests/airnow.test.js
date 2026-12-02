import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { fetchAirNow } from '../scripts/fetch/adapters/airnow.js';

describe('fetchAirNow', () => {
  it('skips when API key is missing', async () => {
    const result = await fetchAirNow([{ slug: 'denver', lat: 39.74, lon: -104.99 }], {});
    assert.equal(result.status, 'skipped');
    assert.equal(result.bySlug.size, 0);
    assert.match(String(result.error), /AIRNOW_API_KEY/);
  });
});

describe('fetchAirNow with mocked fetch', () => {
  /** @type {typeof globalThis.fetch | undefined} */
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  it('requests the 2026 ziplatlong endpoint and maps camelCase fields', async () => {
    /** @type {string[]} */
    const urls = [];
    globalThis.fetch = async (input) => {
      urls.push(String(input));
      return /** @type {Response} */ ({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => [
          {
            dateObserved: '2026-12-02 ',
            hourObserved: '12:00',
            localTimeZone: 'MST',
            reportingAreaName: 'Denver',
            parameterName: 'PM2.5',
            nowcastAQI: 42,
            aqiCategoryName: 'Good',
          },
          {
            dateObserved: '2026-12-02 ',
            hourObserved: '12:00',
            localTimeZone: 'MST',
            reportingAreaName: 'Denver',
            parameterName: 'OZONE',
            nowcastAQI: 30,
            aqiCategoryName: 'Good',
          },
        ],
      });
    };

    const result = await fetchAirNow(
      [
        {
          slug: 'denver',
          lat: 39.74,
          lon: -104.99,
          name: 'Denver',
          region: 'front-range',
          county: 'Denver',
          wfo: 'BOU',
          elevation_ft: 5280,
        },
      ],
      { AIRNOW_API_KEY: 'test-key' },
    );
    assert.equal(result.status, 'ok');
    assert.equal(result.bySlug.size, 1);
    assert.match(urls[0], /\/aq\/observation\/current\/ziplatlong\//);
    assert.doesNotMatch(urls[0], /latLong\/current/);
    const row = /** @type {Record<string, any>} */ (result.bySlug.get('denver'));
    assert.equal(row.aqi, 42);
    assert.equal(row.category, 'Good');
    assert.equal(row.parameter, 'PM2.5');
    assert.equal(row.reporting_area, 'Denver');
    assert.equal(row.observed, '2026-12-02 12:00');
    // OZONE is normalized back to O3 for the published UI shape.
    assert.equal(row.by_parameter.O3?.aqi, 30);
    assert.equal(row.by_parameter['PM2.5']?.aqi, 42);
  });

  it('still accepts the legacy PascalCase shape', async () => {
    globalThis.fetch = async () =>
      /** @type {Response} */ ({
        ok: true,
        status: 200,
        text: async () => '[]',
        json: async () => [
          {
            ParameterName: 'PM2.5',
            AQI: 42,
            Category: { Name: 'Good' },
            ReportingArea: 'Denver',
            DateObserved: '2026-07-20',
            HourObserved: 12,
          },
        ],
      });

    const result = await fetchAirNow(
      [
        {
          slug: 'denver',
          lat: 39.74,
          lon: -104.99,
          name: 'Denver',
          region: 'front-range',
          county: 'Denver',
          wfo: 'BOU',
          elevation_ft: 5280,
        },
      ],
      { AIRNOW_API_KEY: 'test-key' },
    );
    const row = result.bySlug.get('denver');
    assert.equal(row?.aqi, 42);
    assert.equal(row?.category, 'Good');
    assert.equal(row?.observed, '2026-07-20 12:00');
  });
});
