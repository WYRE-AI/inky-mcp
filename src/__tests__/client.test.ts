import { afterEach, describe, expect, it, vi } from 'vitest';
import { InkyClient, buildPath, encodeSegment, logSafeErrorCode, logSafePath } from '../client.js';
import { InkyApiError, MissingCredentialsError, RequestAbortedError, RequestRejectedError } from '../errors.js';
import { EU_CREDS, TEST_KEY, mockFetch, testConfig } from './helpers.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('path encoding', () => {
  it('encodes dynamic segments and refuses dot-segments / controls', () => {
    expect(encodeSegment('a/b', 'id')).toBe('a%2Fb');
    expect(buildPath`/v1/teams/${['team_id', 't1']}/x`).toBe('/v1/teams/t1/x');
    expect(() => encodeSegment('.', 'id')).toThrow(RequestRejectedError);
    expect(() => encodeSegment('..\n', 'id')).toThrow(RequestRejectedError);
  });

  it('logSafePath redacts emails and opaque ids to a route template', () => {
    expect(logSafePath('/beta/teams/t1/admins/user%40acme.com')).toBe('/beta/teams/{id}/admins/{email}');
    expect(logSafePath('/v1/teams')).toBe('/v1/teams');
  });

  it('logSafeErrorCode allowlists UPPER_SNAKE vendor tokens only', () => {
    expect(logSafeErrorCode('RATE_LIMITED')).toBe('RATE_LIMITED');
    expect(logSafeErrorCode('POLLED_TOO_SOON')).toBe('POLLED_TOO_SOON');
    expect(logSafeErrorCode('user@example.com leaked')).toBe('[invalid_code]');
    expect(logSafeErrorCode('lower_case')).toBe('[invalid_code]');
    expect(logSafeErrorCode('A'.repeat(65))).toBe('[invalid_code]');
    expect(logSafeErrorCode(undefined)).toBe('[invalid_code]');
  });
});

describe('InkyClient', () => {
  it('sends X-API-Key only to the configured origin and never follows redirects', async () => {
    const { fetch, requests } = mockFetch((url) => {
      if (url.pathname === '/v1/me') {
        return new Response(JSON.stringify({ teamid: 't' }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-request-id': 'r1' },
        });
      }
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
    });
    const client = new InkyClient(EU_CREDS, testConfig(), { fetch });
    const me = await client.get('/v1/me');
    expect(me.requestId).toBe('r1');
    expect(requests[0].headers['x-api-key']).toBe(TEST_KEY);
    expect(requests[0].url.origin).toBe('https://api.eu.inkyphishfence.com');
    expect(requests[0].redirect).toBe('manual');

    await expect(client.get('/v1/teams')).rejects.toMatchObject({ code: 'UNEXPECTED_REDIRECT' });
  });

  it('refuses paths that escape the origin and unauthenticated calls without a key when required', async () => {
    const client = new InkyClient({ baseUrl: EU_CREDS.baseUrl, region: 'eu' }, testConfig(), {
      fetch: mockFetch(() => new Response('{}')).fetch,
    });
    await expect(client.get('/v1/me')).rejects.toBeInstanceOf(MissingCredentialsError);
    expect(() => client.resolveUrl('https://evil.example/')).toThrow(RequestRejectedError);
    expect(() => client.resolveUrl('//evil.example/')).toThrow(RequestRejectedError);
  });

  it('maps error envelopes and retries 429 with Retry-After', async () => {
    let hits = 0;
    const { fetch, requests } = mockFetch(() => {
      hits += 1;
      if (hits === 1) {
        return new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const sleeps: number[] = [];
    const client = new InkyClient(EU_CREDS, testConfig({ maxRetries: 2 }), {
      fetch,
      sleep: async (ms) => void sleeps.push(ms),
    });
    const res = await client.get<{ ok: boolean }>('/v1/usage');
    expect(res.data.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(sleeps[0]).toBe(0);
  });

  it('does not retry POLLED_TOO_SOON', async () => {
    const { fetch } = mockFetch(() =>
      new Response(JSON.stringify({ error: { code: 'POLLED_TOO_SOON', message: 'wait' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '1' },
      }),
    );
    const client = new InkyClient(EU_CREDS, testConfig({ maxRetries: 3 }), { fetch });
    await expect(client.get('/beta/reported_mail')).rejects.toMatchObject({
      code: 'POLLED_TOO_SOON',
    } satisfies Partial<InkyApiError>);
  });

  it('never logs the API key in thrown messages', async () => {
    const { fetch } = mockFetch(() =>
      new Response(JSON.stringify({ error: { code: 'INVALID_API_KEY', message: `bad ${TEST_KEY}` } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const client = new InkyClient(EU_CREDS, testConfig(), { fetch });
    try {
      await client.get('/v1/me');
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain(TEST_KEY);
      expect((error as Error).message).toContain('[redacted]');
    }
  });

  it('normalizes body-stream failures to InkyApiError with status and request id', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        controller.error(new TypeError('network truncated'));
      },
    });
    const { fetch } = mockFetch(
      () =>
        new Response(stream, {
          status: 503,
          headers: { 'content-type': 'application/json', 'x-request-id': 'req-body-fail' },
        }),
    );
    const client = new InkyClient(EU_CREDS, testConfig({ maxRetries: 0 }), { fetch });
    await expect(client.get('/v1/usage')).rejects.toMatchObject({
      name: 'InkyApiError',
      status: 503,
      code: 'NETWORK_ERROR',
      requestId: 'req-body-fail',
      endpoint: '/v1/usage',
    } satisfies Partial<InkyApiError>);
  });

  it('preserves Retry-After when the body stream fails after 429 headers', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new TypeError('body failed'));
      },
    });
    const { fetch } = mockFetch(
      () =>
        new Response(stream, {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'req-ra',
            'retry-after': '120',
          },
        }),
    );
    const sleeps: number[] = [];
    const client = new InkyClient(EU_CREDS, testConfig({ maxRetries: 2, maxRetryWaitSeconds: 30 }), {
      fetch,
      sleep: async (ms) => void sleeps.push(ms),
    });
    await expect(client.get('/v1/usage')).rejects.toMatchObject({
      status: 429,
      code: 'NETWORK_ERROR',
      retryAfterSeconds: 120,
      requestId: 'req-ra',
    } satisfies Partial<InkyApiError>);
    expect(sleeps).toHaveLength(0);
  });

  it('aborts mid-fetch when the request signal fires and does not retry', async () => {
    const ac = new AbortController();
    let fetchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    let attempts = 0;
    const fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      attempts += 1;
      fetchStarted();
      const signal = init?.signal;
      await new Promise<never>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
      return new Response('{}');
    }) as typeof globalThis.fetch;

    const client = new InkyClient(EU_CREDS, testConfig({ maxRetries: 3 }), {
      fetch,
      signal: ac.signal,
      sleep: async () => {
        throw new Error('sleep must not run after mid-fetch abort');
      },
    });
    const pending = client.get('/v1/me');
    await started;
    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(RequestAbortedError);
    expect(attempts).toBe(1);
  });

  it('aborts during backoff and does not start another attempt', async () => {
    const ac = new AbortController();
    let attempts = 0;
    const fetch = (async () => {
      attempts += 1;
      return new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '60' },
      });
    }) as typeof globalThis.fetch;

    let sleepStarted!: () => void;
    const inBackoff = new Promise<void>((resolve) => {
      sleepStarted = resolve;
    });
    const client = new InkyClient(EU_CREDS, testConfig({ maxRetries: 3, maxRetryWaitSeconds: 120 }), {
      fetch,
      signal: ac.signal,
      sleep: async (_ms, signal) => {
        sleepStarted();
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new RequestAbortedError());
            return;
          }
          const timer = setTimeout(resolve, 60_000);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new RequestAbortedError());
            },
            { once: true },
          );
        });
      },
    });
    const pending = client.get('/v1/usage');
    await inBackoff;
    expect(attempts).toBe(1);
    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(RequestAbortedError);
    expect(attempts).toBe(1);
  });

  it('aborts during production defaultSleep backoff without a sleep override', async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    let attempts = 0;
    const fetch = (async () => {
      attempts += 1;
      return new Response(JSON.stringify({ error: { code: 'SERVICE_OVERLOADED', message: 'busy' } }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': '60' },
      });
    }) as typeof globalThis.fetch;

    // No sleep override: exercises production defaultSleep abort handling.
    const client = new InkyClient(EU_CREDS, testConfig({ maxRetries: 3, maxRetryWaitSeconds: 120 }), {
      fetch,
      signal: ac.signal,
    });

    const pending = client.get('/v1/usage');
    // Settle the first attempt and enter defaultSleep (60s timer scheduled; do not advance it).
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);

    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(RequestAbortedError);
    expect(attempts).toBe(1);
  });
});

