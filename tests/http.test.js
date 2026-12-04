import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { runAdapterSafely } from '../scripts/lib/adapter-runner.js';
import {
  fetchJson,
  fetchWithTimeout,
  formatFetchErrorCause,
  httpStatusOf,
  isExhaustedQuotaError,
  isRateLimitError,
  isTransientFetchError,
  sanitizeErrorMessage,
  sanitizeUrlForError,
} from '../scripts/lib/http.js';

describe('sanitizeUrlForError', () => {
  it('redacts API_KEY query params', () => {
    const url =
      'https://www.airnowapi.org/aq/observation/latLong/current/?format=application/json&API_KEY=super-secret';
    const safe = sanitizeUrlForError(url);
    assert.match(safe, /API_KEY=%5Bredacted%5D|API_KEY=\[redacted\]/);
    assert.doesNotMatch(safe, /super-secret/);
  });

  it('redacts api_key in malformed URL strings', () => {
    const safe = sanitizeErrorMessage(
      'HTTP 401 for https://example.com?api_key=abc123&x=1: unauthorized',
    );
    assert.doesNotMatch(safe, /abc123/);
    assert.match(safe, /api_key=\[redacted\]/i);
  });

  it('redacts Bearer and Authorization values', () => {
    const bearer = sanitizeErrorMessage('upstream said Bearer sk-live-super-secret-token');
    assert.doesNotMatch(bearer, /sk-live-super-secret-token/);
    assert.match(bearer, /Bearer \[redacted\]/);

    const auth = sanitizeErrorMessage(
      'body: {"error":"denied","hint":"Authorization: Bearer eyJhbGciOi.secret"}',
    );
    assert.doesNotMatch(auth, /eyJhbGciOi\.secret/);
    assert.match(auth, /Authorization:\s*\[redacted\]/i);
  });

  it('redacts X-API-Key header-style secrets', () => {
    const hdr = sanitizeErrorMessage('upstream echo X-API-Key: pa-super-secret-key');
    assert.doesNotMatch(hdr, /pa-super-secret-key/);
    assert.match(hdr, /X-API-Key=\[redacted\]/i);
  });
});

describe('isTransientFetchError', () => {
  it('treats connect timeout and abort as transient', () => {
    const connect = new Error('fetch failed (UND_ERR_CONNECT_TIMEOUT)');
    connect.cause = { code: 'UND_ERR_CONNECT_TIMEOUT' };
    assert.equal(isTransientFetchError(connect), true);

    const abort = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    assert.equal(isTransientFetchError(abort), true);
  });

  it('does not treat HTTP status errors as transient', () => {
    assert.equal(
      isTransientFetchError(new Error('HTTP 402 for https://example.com/: paid')),
      false,
    );
    assert.equal(
      isTransientFetchError(new Error('HTTP 500 for https://example.com/: boom')),
      false,
    );
  });
});

describe('isRateLimitError / isExhaustedQuotaError', () => {
  it('classifies 429s from the status code and the message', () => {
    const withStatus = Object.assign(new Error('HTTP 429 for https://x/: slow down'), {
      status: 429,
    });
    assert.equal(isRateLimitError(withStatus), true);
    assert.equal(isRateLimitError(new Error('HTTP 429 for https://x/: slow down')), true);
    assert.equal(isRateLimitError(new Error('HTTP 500 for https://x/: boom')), false);
  });

  it('marks daily/hourly quota exhaustion as terminal for the run', () => {
    const daily = Object.assign(
      new Error(
        'HTTP 429 for https://api.open-meteo.com/v1/forecast: {"reason":"Daily API request limit exceeded. Please try again tomorrow.","error":true}',
      ),
      { status: 429 },
    );
    assert.equal(isExhaustedQuotaError(daily), true);

    const hourly = new Error('Hourly API request limit exceeded. Please try again later.');
    assert.equal(isExhaustedQuotaError(hourly), true);

    const minutely = new Error('HTTP 429 for https://x/: Minutely API request limit exceeded');
    assert.equal(isRateLimitError(minutely), true);
    assert.equal(isExhaustedQuotaError(minutely), false);
  });
});

describe('fetchJson error status', () => {
  /** @type {typeof globalThis.fetch | undefined} */
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  it('preserves the HTTP status on the thrown error', async () => {
    globalThis.fetch = async () =>
      /** @type {Response} */ ({
        ok: false,
        status: 429,
        text: async () => 'Daily API request limit exceeded',
        json: async () => ({}),
      });
    await assert.rejects(
      () => fetchJson('https://example.com/limited'),
      (err) => {
        assert.equal(httpStatusOf(err), 429);
        assert.equal(isExhaustedQuotaError(err), true);
        return true;
      },
    );
  });
});

describe('runAdapterSafely', () => {
  it('returns adapter result on success', async () => {
    const bySlug = new Map([['denver', { ok: true }]]);
    const result = await runAdapterSafely(async () => ({
      status: 'ok',
      bySlug,
      calls: 2,
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.bySlug.size, 1);
    assert.equal(result.calls, 2);
  });

  it('catches throws and returns error status without leaking secrets', async () => {
    const result = await runAdapterSafely(async () => {
      throw new Error('HTTP 403 for https://api.example/?API_KEY=leak-me: forbidden');
    });
    assert.equal(result.status, 'error');
    assert.equal(result.bySlug.size, 0);
    assert.doesNotMatch(String(result.error), /leak-me/);
    assert.match(String(result.error), /API_KEY=\[redacted\]/i);
  });
});

describe('formatFetchErrorCause', () => {
  it('labels AbortError as timeout', () => {
    const err = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    assert.equal(formatFetchErrorCause(err), 'timeout');
  });

  it('surfaces cause.code when present', () => {
    const err = new Error('fetch failed');
    err.cause = { code: 'ECONNRESET' };
    assert.equal(formatFetchErrorCause(err), 'ECONNRESET');
  });
});

describe('fetchWithTimeout / fetchJson', () => {
  /** @type {typeof globalThis.fetch | undefined} */
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  it('aborts when the request exceeds timeoutMs', async () => {
    globalThis.fetch = async (_url, init) => {
      const signal = init?.signal;
      return new Promise((_resolve, reject) => {
        if (!signal) {
          reject(new Error('missing abort signal'));
          return;
        }
        if (signal.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      });
    };

    await assert.rejects(
      () => fetchWithTimeout('https://example.com/slow', { timeoutMs: 30 }),
      (err) => err instanceof Error && err.name === 'AbortError',
    );
  });

  it('throws on non-OK responses with redacted URL secrets', async () => {
    globalThis.fetch = async () =>
      /** @type {Response} */ ({
        ok: false,
        status: 401,
        text: async () => 'unauthorized API_KEY=should-not-matter',
        json: async () => ({}),
      });

    await assert.rejects(
      () => fetchJson('https://api.example.com/data?API_KEY=super-secret'),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /HTTP 401/);
        assert.doesNotMatch(err.message, /super-secret/);
        assert.match(err.message, /API_KEY=%5Bredacted%5D|API_KEY=\[redacted\]/);
        return true;
      },
    );
  });

  it('returns parsed JSON on success', async () => {
    globalThis.fetch = async () =>
      /** @type {Response} */ ({
        ok: true,
        status: 200,
        text: async () => '{"ok":true}',
        json: async () => ({ ok: true }),
      });
    const data = await fetchJson('https://example.com/ok');
    assert.deepEqual(data, { ok: true });
  });

  it('retries transient failures then succeeds', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('fetch failed');
        err.cause = { code: 'UND_ERR_CONNECT_TIMEOUT' };
        throw err;
      }
      return /** @type {Response} */ ({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({ ok: true }),
      });
    };
    const data = await fetchJson('https://example.com/flaky', { retries: 2, timeoutMs: 5_000 });
    assert.deepEqual(data, { ok: true });
    assert.equal(calls, 2);
  });

  it('exhausts retries and throws a sanitized error', async () => {
    globalThis.fetch = async () => {
      const err = new Error('fetch failed');
      err.cause = { code: 'ETIMEDOUT' };
      throw err;
    };
    await assert.rejects(
      () =>
        fetchWithTimeout('https://example.com/down?API_KEY=secret', {
          retries: 1,
          timeoutMs: 1_000,
        }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /ETIMEDOUT|fetch failed/);
        assert.doesNotMatch(err.message, /secret/);
        return true;
      },
    );
  });
});
