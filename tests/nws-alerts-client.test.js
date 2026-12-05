import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  _resetAlertPollingForTests,
  alertsForLocation,
  applyAlertResponse,
  buildAlertIndex,
  getAlertsForLocation,
  hasLiveAlerts,
  normalizeAlertFeature,
  pointInGeometry,
  pointInRing,
  resolveLocationAlerts,
} from '../public/js/nws-alerts.js';

const square = [
  [-105.1, 39.9],
  [-104.9, 39.9],
  [-104.9, 40.1],
  [-105.1, 40.1],
  [-105.1, 39.9],
];

describe('nws-alerts normalize + index', () => {
  it('normalizes raw NWS feature properties into COWX summary shape', () => {
    const { summary, geometry } = normalizeAlertFeature({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [square] },
      properties: {
        id: 'urn:oid:2.49.0.1.840.0.test',
        event: 'Tornado Warning',
        headline: 'Tornado Warning for Boulder',
        description: 'A tornado was spotted.',
        ends: '2026-07-28T20:00:00-06:00',
        severity: 'Extreme',
        areaDesc: 'Boulder; Jefferson',
      },
    });
    assert.equal(summary.event, 'Tornado Warning');
    assert.equal(summary.severity, 'Extreme');
    assert.equal(summary.id, 'urn:oid:2.49.0.1.840.0.test');
    assert.equal(summary.url, 'https://api.weather.gov/alerts/urn:oid:2.49.0.1.840.0.test');
    assert.ok(geometry);
  });

  it('builds https alert URL from absolute @id', () => {
    const { summary } = normalizeAlertFeature({
      properties: {
        '@id': 'https://api.weather.gov/alerts/abc',
        event: 'Watch',
      },
    });
    assert.equal(summary.url, 'https://api.weather.gov/alerts/abc');
    assert.equal(summary.id, 'https://api.weather.gov/alerts/abc');
  });

  it('indexes counties from areaDesc and geometry features', () => {
    const { byCounty, alertsGeoJson } = buildAlertIndex([
      {
        geometry: { type: 'Polygon', coordinates: [square] },
        properties: {
          id: 'a1',
          event: 'Wind Advisory',
          areaDesc: 'Boulder County; Weld',
          ends: null,
          headline: 'Wind',
        },
      },
      {
        geometry: null,
        properties: {
          id: 'a2',
          event: 'Winter Weather Advisory',
          areaDesc: 'Denver',
          ends: null,
          headline: 'Snow',
        },
      },
    ]);
    assert.equal(byCounty.get('boulder')?.length, 1);
    assert.equal(byCounty.get('weld')?.length, 1);
    assert.equal(byCounty.get('denver')?.length, 1);
    assert.equal(alertsGeoJson.features.length, 1);
    assert.equal(alertsGeoJson.features[0].properties.id, 'a1');
  });

  it('indexes Denver, CO areaDesc and FIPS for zone watches without geometry', () => {
    const { byCounty } = buildAlertIndex([
      {
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [-104.93, 39.63],
              [-104.68, 39.63],
              [-104.68, 39.82],
              [-104.93, 39.82],
              [-104.93, 39.63],
            ],
          ],
        },
        properties: {
          id: 'ffw',
          event: 'Flash Flood Warning',
          areaDesc: 'Adams, CO; Western Arapahoe, CO; Denver, CO',
          severity: 'Severe',
          ends: null,
          headline: 'FFW',
          geocode: { SAME: ['008001', '008005', '008031'], UGC: ['COC001', 'COC005', 'COC031'] },
        },
      },
      {
        geometry: null,
        properties: {
          id: 'flood-watch',
          event: 'Flood Watch',
          areaDesc:
            'North Douglas County Below 6000 Feet/Denver/West Adams and Arapahoe Counties/East Broomfield County',
          severity: 'Severe',
          ends: null,
          headline: 'Flood Watch',
          geocode: {
            SAME: ['008031', '008001', '008005', '008035'],
            UGC: ['COZ041'],
          },
        },
      },
    ]);

    const denver = byCounty.get('denver') ?? [];
    assert.equal(denver.length, 2);
    assert.deepEqual(denver.map((a) => a.id).sort(), ['ffw', 'flood-watch']);

    // Catalog downtown Denver is west of the FFW polygon — county match still applies.
    const matched = alertsForLocation(39.7392, -104.9903, 'Denver', byCounty, {
      features: [],
    });
    assert.equal(matched.length, 2);
  });
});

describe('nws-alerts geometry matching', () => {
  it('detects point inside ring', () => {
    assert.equal(pointInRing(-105.0, 40.0, square), true);
    assert.equal(pointInRing(-106.0, 40.0, square), false);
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
    assert.deepEqual(merged.map((a) => a.id).sort(), ['a1', 'a2']);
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
});

describe('nws-alerts live resolve', () => {
  beforeEach(() => {
    _resetAlertPollingForTests();
  });

  it('falls back to payload alerts until live data is ready', () => {
    const payload = {
      lat: 40.0,
      lon: -105.0,
      county: 'Boulder',
      alerts: [{ id: 'cached', event: 'Cached Alert' }],
    };
    assert.equal(hasLiveAlerts(), false);
    const alerts = resolveLocationAlerts(payload, null);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].id, 'cached');
  });

  it('prefers live alerts and uses pin coordinates for geometry', () => {
    applyAlertResponse({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [square] },
          properties: {
            id: 'live-poly',
            event: 'Tornado Warning',
            headline: 'Tornado',
            description: '',
            ends: null,
            severity: 'Extreme',
            areaDesc: 'Weld',
          },
        },
      ],
    });
    assert.equal(hasLiveAlerts(), true);

    // Catalog point outside square, pin inside — pin should match.
    const data = {
      lat: 41.0,
      lon: -106.0,
      county: 'Larimer',
      alerts: [{ id: 'cached', event: 'Stale' }],
    };
    const withPin = resolveLocationAlerts(data, { lat: 40.0, lon: -105.0 });
    assert.equal(withPin.length, 1);
    assert.equal(withPin[0].id, 'live-poly');

    const catalogOnly = resolveLocationAlerts(data, null);
    assert.equal(catalogOnly.length, 0);

    assert.equal(getAlertsForLocation(40.0, -105.0, 'weld').length, 1);
  });

  it('applyAlertResponse reports unchanged when ids are stable', () => {
    const payload = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: null,
          properties: { id: 'x', event: 'Watch', areaDesc: 'Denver', headline: 'h' },
        },
      ],
    };
    assert.equal(applyAlertResponse(payload).changed, true);
    assert.equal(applyAlertResponse(payload).changed, false);
  });
});
