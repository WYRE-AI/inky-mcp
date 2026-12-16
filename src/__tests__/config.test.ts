import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseRegion, parseTestBaseUrl } from '../config.js';
import { redact, maskInkyKey } from '../utils/logger.js';

describe('config', () => {
  it('defaults to us region and sensible limits', () => {
    const c = loadConfig({});
    expect(c.defaultRegion).toBe('us');
    expect(c.timeoutMs).toBe(30_000);
    expect(c.maxRetries).toBe(2);
    expect(c.testBaseUrl).toBeUndefined();
  });

  it('accepts only us|eu for INKY_REGION', () => {
    expect(loadConfig({ INKY_REGION: 'eu' }).defaultRegion).toBe('eu');
    expect(loadConfig({ INKY_REGION: 'US' }).defaultRegion).toBe('us');
    expect(() => loadConfig({ INKY_REGION: 'ap' })).toThrow(ConfigError);
    expect(() => parseRegion('au', 'X-Inky-Region')).toThrow(/us, eu/);
  });

  it('never accepts a free-form base URL via env', () => {
    // INKY_API_BASE_URL is intentionally unsupported.
    const c = loadConfig({ INKY_API_BASE_URL: 'https://evil.example.com' } as NodeJS.ProcessEnv);
    expect(c.defaultRegion).toBe('us');
    expect((c as { pinnedBaseUrl?: string }).pinnedBaseUrl).toBeUndefined();
  });

  it('accepts loopback-only INKY_TEST_BASE_URL', () => {
    expect(parseTestBaseUrl('http://127.0.0.1:9999')).toBe('http://127.0.0.1:9999');
    expect(() => parseTestBaseUrl('https://api.inkyphishfence.com')).toThrow(ConfigError);
    expect(() => parseTestBaseUrl('http://evil.example.com')).toThrow(ConfigError);
  });

  it('rejects out-of-range integers', () => {
    expect(() => loadConfig({ INKY_TIMEOUT_MS: '100' })).toThrow(ConfigError);
    expect(() => loadConfig({ INKY_MAX_RETRIES: '9' })).toThrow(ConfigError);
  });
});

describe('redaction', () => {
  it('masks INKY keys and redacts sensitive object keys', () => {
    const key = 'inky_ext_ABCDEFGH1234567890zzzzzzzzzzzzzzzz';
    const masked = maskInkyKey(`using ${key}`);
    expect(masked).toContain('inky_ext_');
    expect(masked).toContain('…[redacted]');
    expect(masked).not.toContain('zzzz');
    expect(masked.length).toBeLessThan(`using ${key}`.length);
    expect(redact({ apiKey: key, ok: true })).toEqual({ apiKey: '[redacted]', ok: true });
    expect(redact({ 'X-Inky-Api-Key': key })).toEqual({ 'X-Inky-Api-Key': '[redacted]' });
  });
});
