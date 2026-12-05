import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  alertsForLocation,
  pointInGeometry,
  pointInRing,
  resolveNwsProductUrl,
  snippetFromNwsProduct,
} from '../scripts/fetch/adapters/nws.js';

describe('snippetFromNwsProduct', () => {
  it('extracts AFD synopsis block', () => {
    const text = `.SYNOPSIS...\nSunny skies today.\n\n.DISCUSSION...\nLonger text here.`;
    const snip = snippetFromNwsProduct('AFD', text);
    assert.match(snip, /SYNOPSIS/i);
    assert.ok(!snip.includes('Longer text'));
  });

  it('prefers FWF discussion block when present', () => {
    const text = `PRELIMINARY...\nIgnore\n\n.DISCUSSION...\nCritical fire weather expected east.\n\n.WINDS...\nGusty.`;
    const snip = snippetFromNwsProduct('FWF', text);
    assert.match(snip, /Critical fire weather/i);
  });

  it('falls back to trimmed text for HWO', () => {
    const snip = snippetFromNwsProduct('HWO', '  Short outlook.  ');
    assert.equal(snip, 'Short outlook.');
  });
});

describe('resolveNwsProductUrl', () => {
  it('builds https product URL from a relative id', () => {
    assert.equal(
      resolveNwsProductUrl('abc-123-uuid'),
      'https://api.weather.gov/products/abc-123-uuid',
    );
  });

  it('allows a full api.weather.gov HTTPS URL', () => {
    const url = 'https://api.weather.gov/products/abc-123-uuid';
    assert.equal(resolveNwsProductUrl(url), url);
  });

  it('rejects http, other hosts, and path tricks', () => {
    assert.equal(resolveNwsProductUrl('http://api.weather.gov/products/x'), null);
    assert.equal(resolveNwsProductUrl('https://evil.example/products/x'), null);
    assert.equal(resolveNwsProductUrl('../etc/passwd'), null);
    assert.equal(resolveNwsProductUrl('foo/bar'), null);
    assert.equal(resolveNwsProductUrl(''), null);
    assert.equal(resolveNwsProductUrl(null), null);
  });
});

describe('nws geometry alerts', () => {
  const square = [
    [-105.1, 39.9],
    [-104.9, 39.9],
    [-104.9, 40.1],
    [-105.1, 40.1],
    [-105.1, 39.9],
  ];

  it('detects point inside ring', () => {
    assert.equal(pointInRing(-105.0, 40.0, square), true);
    assert.equal(pointInRing(-106.0, 40.0, square), false);
  });

  it('skips null or non-finite ring vertices without throwing', () => {
    const dirty = [
      null,
      [-105.1, 39.9],
      [undefined, 40],
      [-104.9, 39.9],
      [-104.9, 40.1],
      [-105.1, 40.1],
      [-105.1, 39.9],
    ];
    assert.equal(pointInRing(-105.0, 40.0, /** @type {any} */ (dirty)), true);
    assert.equal(pointInRing(-106.0, 40.0, /** @type {any} */ (dirty)), false);
  });

  it('handles polygon geometry', () => {
    assert.equal(pointInGeometry(-105.0, 40.0, { type: 'Polygon', coordinates: [square] }), true);
  });

  it('merges county and geometry alerts without duplicates', () => {
    const byCounty = new Map([
      ['boulder', [{ id: 'a1', event: 'Wind Advisory', ends: '2026-07-20', headline: 'Wind' }]],
    ]);
    const geo = {
      features: [
        {
          geometry: { type: 'Polygon', coordinates: [square] },
          properties: {
            id: 'a2',
            event: 'Red Flag Warning',
            ends: '2026-07-20',
            headline: 'Fire',
          },
        },
        {
          geometry: { type: 'Polygon', coordinates: [square] },
          properties: {
            id: 'a1',
            event: 'Wind Advisory',
            ends: '2026-07-20',
            headline: 'Wind',
          },
        },
      ],
    };
    const merged = alertsForLocation(40.0, -105.0, 'boulder', byCounty, geo);
    assert.equal(merged.length, 2);
    assert.ok(merged.some((a) => a.id === 'a2'));
  });

  it('excludes county-named elevation bands whose polygon does not contain the point', () => {
    const farSquare = [
      [-106.1, 40.9],
      [-105.9, 40.9],
      [-105.9, 41.1],
      [-106.1, 41.1],
      [-106.1, 40.9],
    ];
    const byCounty = new Map([
      [
        'boulder',
        [
          {
            id: 'wwa-high',
            event: 'Winter Weather Advisory',
            ends: '2026-12-06',
            headline: 'Winter Weather Advisory',
            areaDesc: 'Northwest Boulder Counties Above 9000 Feet',
          },
          {
            id: 'wwa-low',
            event: 'Winter Weather Advisory',
            ends: '2026-12-06',
            headline: 'Winter Weather Advisory',
            areaDesc: 'Boulder Counties Below 6000 Feet',
          },
        ],
      ],
    ]);
    const geo = {
      features: [
        {
          geometry: { type: 'Polygon', coordinates: [farSquare] },
          properties: {
            id: 'wwa-high',
            event: 'Winter Weather Advisory',
            ends: '2026-12-06',
            headline: 'Winter Weather Advisory',
          },
        },
        {
          geometry: { type: 'Polygon', coordinates: [square] },
          properties: {
            id: 'wwa-low',
            event: 'Winter Weather Advisory',
            ends: '2026-12-06',
            headline: 'Winter Weather Advisory',
          },
        },
      ],
    };
    const matched = alertsForLocation(40.0, -105.0, 'boulder', byCounty, geo);
    assert.equal(matched.length, 1);
    assert.equal(matched[0].id, 'wwa-low');
  });

  it('keeps county alerts that have no geometry feature', () => {
    const byCounty = new Map([
      [
        'boulder',
        [
          {
            id: 'watch-no-geom',
            event: 'Flood Watch',
            ends: null,
            headline: 'Flood Watch',
          },
        ],
      ],
    ]);
    const geo = {
      features: [
        {
          geometry: { type: 'Polygon', coordinates: [square] },
          properties: {
            id: 'other',
            event: 'Wind Advisory',
            ends: '2026-07-20',
            headline: 'Wind',
          },
        },
      ],
    };
    const matched = alertsForLocation(40.0, -105.0, 'boulder', byCounty, geo);
    assert.deepEqual(matched.map((a) => a.id).sort(), ['other', 'watch-no-geom']);
  });

  it('includes a polygon hit even when the county index is empty', () => {
    const matched = alertsForLocation(40.0, -105.0, 'boulder', new Map(), {
      features: [
        {
          geometry: { type: 'Polygon', coordinates: [square] },
          properties: {
            id: 'pip-only',
            event: 'Tornado Warning',
            ends: '2026-07-20',
            headline: 'Tornado',
          },
        },
      ],
    });
    assert.equal(matched.length, 1);
    assert.equal(matched[0].id, 'pip-only');
  });

  it('matches Denver, CO areaDesc via normalized county key', () => {
    const byCounty = new Map();
    const summary = {
      id: 'ffw',
      event: 'Flash Flood Warning',
      ends: null,
      headline: 'FFW',
      areaDesc: 'Denver, CO',
    };
    // Simulate fixed indexer: key is normalized "denver", not "denver, co".
    byCounty.set('denver', [summary]);
    const matched = alertsForLocation(39.7392, -104.9903, 'Denver', byCounty, { features: [] });
    assert.equal(matched.length, 1);
    assert.equal(matched[0].id, 'ffw');
  });
});
