import { describe, expect, it, vi } from 'vitest';
import { InkyApiError, RequestAbortedError, formatToolError } from '../errors.js';

describe('formatToolError', () => {
  it('omits upstream code and details from the client payload (SEC L1)', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const text = formatToolError(
      new InkyApiError({
        status: 403,
        code: 'FORBIDDEN',
        message: 'missing messages.read',
        requestId: 'req_abc123',
        endpoint: '/beta/teams/t1/messages',
        details: { permission: 'messages.read', subject: 'user@example.com' },
      }),
    );
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    warn.mockRestore();

    const parsed = JSON.parse(text) as {
      error: Record<string, unknown>;
    };
    expect(parsed.error).toEqual({
      source: 'inky_api',
      http_status: 403,
      message: 'INKY API request failed',
      request_id: 'req_abc123',
    });
    expect(parsed.error).not.toHaveProperty('code');
    expect(parsed.error).not.toHaveProperty('details');
    expect(text).not.toContain('FORBIDDEN');
    expect(text).not.toContain('messages.read');
    expect(text).not.toContain('user@example.com');

    // Server logs allowlist status/code/request id/endpoint + digests — never raw PII.
    expect(logged).toContain('FORBIDDEN');
    expect(logged).toContain('req_abc123');
    expect(logged).toContain('/beta/teams/t1/messages');
    expect(logged).toContain('details_sha256_16');
    expect(logged).not.toContain('user@example.com');
    expect(logged).not.toContain('missing messages.read');
  });

  it('surfaces a stable poll_too_soon recovery signal without the raw vendor code', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const text = formatToolError(
      new InkyApiError({
        status: 429,
        code: 'POLLED_TOO_SOON',
        message: 'wait before re-reading',
        requestId: 'req_poll',
      }),
    );
    warn.mockRestore();

    const parsed = JSON.parse(text) as { error: Record<string, unknown> };
    expect(parsed.error).toMatchObject({
      source: 'inky_api',
      http_status: 429,
      request_id: 'req_poll',
      recovery: 'poll_too_soon',
      hint: expect.stringMatching(/poll_from/i),
    });
    expect(parsed.error).not.toHaveProperty('code');
    expect(text).not.toContain('POLLED_TOO_SOON');
    expect(text).not.toContain('wait before re-reading');
  });

  it('surfaces a specific response_too_large recovery instead of a generic upstream error', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const text = formatToolError(
      new InkyApiError({
        status: 200,
        code: 'RESPONSE_TOO_LARGE',
        message: 'Response of 9000000 bytes exceeds the 5242880-byte limit.',
        requestId: 'req_big',
        endpoint: '/beta/teams/t1/reported_mail/r1',
      }),
    );
    warn.mockRestore();

    const parsed = JSON.parse(text) as { error: Record<string, unknown> };
    expect(parsed.error).toMatchObject({
      source: 'inky_api',
      http_status: 200,
      request_id: 'req_big',
      recovery: 'response_too_large',
      message: expect.stringMatching(/INKY_MAX_RESPONSE_BYTES/),
      hint: expect.stringMatching(/max_items does not help/i),
    });
    expect(parsed.error.message).not.toBe('INKY API request failed');
    expect(parsed.error.hint).toMatch(/64 KiB/);
    expect(parsed.error.hint).toMatch(/50 MiB/);
    expect(parsed.error).not.toHaveProperty('code');
    expect(text).not.toContain('RESPONSE_TOO_LARGE');
    expect(text).not.toContain('9000000');
  });

  it('does not log a caller abort as an upstream INKY API error', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const text = formatToolError(new RequestAbortedError());
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    warn.mockRestore();

    const parsed = JSON.parse(text) as { error: Record<string, unknown> };
    expect(parsed.error).toEqual({
      source: 'inky_mcp',
      code: 'ABORTED',
      message: 'Request cancelled because the HTTP caller disconnected.',
    });
    expect(logged).not.toContain('INKY API error');
    expect(logged).not.toContain('inky_api');
  });
});
