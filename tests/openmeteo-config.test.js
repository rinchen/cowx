import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sanitizeUrlForError } from '../scripts/lib/http.js';
import { openMeteoApiKey, openMeteoBaseUrl, withOpenMeteoKey } from '../scripts/lib/openmeteo.js';

describe('Open-Meteo endpoint config', () => {
  it('uses the free hosts when no key is configured', () => {
    const env = {};
    assert.equal(openMeteoApiKey(env), '');
    assert.equal(openMeteoBaseUrl('forecast', env), 'https://api.open-meteo.com');
    assert.equal(openMeteoBaseUrl('airQuality', env), 'https://air-quality-api.open-meteo.com');
    assert.equal(openMeteoBaseUrl('archive', env), 'https://archive-api.open-meteo.com');
    assert.equal(
      withOpenMeteoKey('https://api.open-meteo.com/v1/forecast?latitude=1', env),
      'https://api.open-meteo.com/v1/forecast?latitude=1',
    );
  });

  it('switches to customer hosts and appends apikey when configured', () => {
    const env = { OPENMETEO_API_KEY: '  secret-key  ' };
    assert.equal(openMeteoApiKey(env), 'secret-key');
    assert.equal(openMeteoBaseUrl('forecast', env), 'https://customer-api.open-meteo.com');
    assert.equal(
      openMeteoBaseUrl('airQuality', env),
      'https://customer-air-quality-api.open-meteo.com',
    );
    assert.equal(openMeteoBaseUrl('archive', env), 'https://customer-archive-api.open-meteo.com');
    assert.equal(
      withOpenMeteoKey('https://customer-api.open-meteo.com/v1/forecast?latitude=1', env),
      'https://customer-api.open-meteo.com/v1/forecast?latitude=1&apikey=secret-key',
    );
    // URLs without a query string still get a valid separator.
    assert.equal(
      withOpenMeteoKey('https://customer-api.open-meteo.com/v1/forecast', env),
      'https://customer-api.open-meteo.com/v1/forecast?apikey=secret-key',
    );
  });

  it('keeps the key out of error messages', () => {
    const url = withOpenMeteoKey('https://customer-api.open-meteo.com/v1/forecast?latitude=1', {
      OPENMETEO_API_KEY: 'super-secret',
    });
    const safe = sanitizeUrlForError(url);
    assert.doesNotMatch(safe, /super-secret/);
    assert.match(safe, /apikey=%5Bredacted%5D|apikey=\[redacted\]/i);
  });
});
