/**
 * Verifies the Conduit gateway's service-to-service auth header
 * (gateway#377 parity). Near-verbatim port of Conduit's verifyS2sHeader.
 *
 * Empty secret => always returns false. The HTTP transport refuses to start
 * when CONDUIT_S2S_SECRET is empty or a known placeholder, unless
 * MCP_ALLOW_INSECURE_DEV=1 (local development only, loopback bind).
 * Reference CONDUIT_S2S_SECRET by name only; never log the value.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Request header carrying the S2S proof. Node lowercases incoming header names. */
export const S2S_HEADER = 'x-gateway-s2s';

const HEADER_VALUE_RE = /^t=(\d{1,15}),v1=([0-9a-f]{64})$/;

/**
 * Verify `X-Gateway-S2S` (`t=<unix>,v1=<hmac>`) against `secret`.
 * MAC covers `t=` only (fleet gateway#377 contract shared with foundu-mcp).
 */
export function verifyS2sHeader(
  headerValue: string | undefined,
  secret: string,
  maxSkewSeconds = 300,
): boolean {
  if (!secret || !headerValue) return false;
  const match = HEADER_VALUE_RE.exec(headerValue);
  if (!match) return false;
  const t = Number(match[1]);
  if (!Number.isSafeInteger(t)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > maxSkewSeconds) return false;
  const expected = createHmac('sha256', secret).update(`t=${t}`).digest();
  const provided = Buffer.from(match[2], 'hex');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/** Build a header value (tests / smoke act as the gateway). */
export function signS2sHeader(secret: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', secret).update(`t=${nowSeconds}`).digest('hex');
  return `t=${nowSeconds},v1=${mac}`;
}
