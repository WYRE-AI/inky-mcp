import { describe, expect, it, vi } from 'vitest';
import { InkyApiError, formatToolError } from '../errors.js';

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
});
