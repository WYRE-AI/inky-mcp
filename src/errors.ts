/**
 * Error types and the per-code guidance from INKY's "Errors and rate limits"
 * guide. Tools surface these as isError results; nothing here ever includes
 * the API key or request headers.
 */

import { createHash } from "node:crypto";
import { logger, maskInkyKey } from "./utils/logger.js";

/** Vendor error codes are UPPER_SNAKE tokens; anything else is not logged as-is. */
const VENDOR_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Log-safe vendor code: fixed token format only (no free-form / PII-bearing strings). */
export function logSafeErrorCode(code: string | undefined): string {
  if (typeof code === "string" && VENDOR_ERROR_CODE.test(code)) return code;
  return "[invalid_code]";
}

/** Parsed rate-limit headers from an INKY response, when present. */
export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  reset?: number;
}

/**
 * Error raised for a failed INKY HTTP call. `details` and the upstream
 * `message` stay server-side; client tool results expose only a generic
 * payload (SEC L1).
 */
export class InkyApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly retryAfterSeconds?: number;
  readonly details?: unknown;
  readonly rateLimit?: RateLimitInfo;
  /** Relative API path that failed (never includes query secrets). */
  readonly endpoint?: string;

  constructor(init: {
    status: number;
    code: string;
    message: string;
    requestId?: string;
    retryAfterSeconds?: number;
    details?: unknown;
    rateLimit?: RateLimitInfo;
    endpoint?: string;
  }) {
    super(maskInkyKey(init.message));
    this.name = "InkyApiError";
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.details = init.details;
    this.rateLimit = init.rateLimit;
    this.endpoint = init.endpoint;
  }
}

/** Raised when no usable credentials exist for this call. */
export class MissingCredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingCredentialsError";
  }
}

/** Raised before any request is sent (invalid path, bad arguments, …). */
export class RequestRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestRejectedError";
  }
}

/** Raised when the HTTP caller disconnects mid-flight (not an upstream failure). */
export class RequestAbortedError extends Error {
  constructor(message = "Request cancelled because the HTTP caller disconnected.") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

const GUIDANCE: Record<string, string> = {
  MISSING_API_KEY: "No API key was sent. Configure INKY_API_KEY (stdio/env mode) or the X-Inky-Api-Key gateway header.",
  INVALID_API_KEY:
    "The API key is unknown or revoked. Check that the key belongs to this region (EU keys only work on api.eu.inkyphishfence.com, US keys on api.inkyphishfence.com) and has not been rotated or revoked. Do not retry.",
  EXPIRED_API_KEY: "The API key has expired. Rotate it in the INKY console (Settings → API Keys).",
  UNAUTHORIZED: "Authentication failed. Treat like an invalid key; do not retry.",
  PLATFORM_SIGNATURE_INVALID:
    "INKY expected an HMAC platform signature. Only partner keys whose role ends in _integration must sign; this server does not sign requests. Use a customer-issued console key.",
  PLATFORM_SIGNATURE_REPLAYED: "INKY rejected a replayed platform signature. This server does not sign requests.",
  FORBIDDEN:
    "The key lacks the permission this operation needs. Call inky_test_connection to see the key's permissions, then add the family (e.g. messages.read) to the key in the INKY console.",
  NOT_ENTITLED: "The organization is not entitled to this API surface (management families need an active Kaseya relationship). Contact INKY.",
  NO_SUBSCRIPTION: "The team has no active product subscription. Billing issue, not permissions.",
  TEAM_SUSPENDED: "The team is suspended. Configuration changes are withheld; reads keep working.",
  NOT_FOUND: "Not found, or outside the API key's scope (INKY deliberately does not distinguish the two). Check the id with inky_teams_list.",
  VALIDATION_ERROR: "INKY rejected a parameter. Fix the request; retrying will not help.",
  INVALID_CURSOR: "The pagination cursor is invalid, stale or from another endpoint. Restart paging without a cursor.",
  RATE_LIMITED: "INKY rate limit reached. Wait for the Retry-After interval and slow down; budgets are shared per node and per organization.",
  POLLED_TOO_SOON:
    "The same first page of reported mail was read less than 60 seconds ago. Instead of waiting, poll with updated_since set to the poll_from value of the previous read.",
  INTERNAL_ERROR: "INKY had an unexpected server error. Retry later.",
  UPSTREAM_UNAVAILABLE: "A service this INKY endpoint depends on is unavailable. Retry shortly.",
  SERVICE_OVERLOADED: "INKY is temporarily at capacity. Back off and retry after the Retry-After interval.",
  TIMEOUT: "The request to INKY timed out. Narrow the query (shorter window, smaller limit) or retry.",
  NETWORK_ERROR: "Could not reach the INKY API. Check network connectivity and the configured region.",
  RESPONSE_TOO_LARGE:
    "INKY's response exceeded INKY_MAX_RESPONSE_BYTES before projection. Raise that limit within its supported range (64 KiB–50 MiB). Lowering max_items does not help — it only trims the local projection after the upstream body is received.",
  UNEXPECTED_REDIRECT: "INKY answered with a redirect. Redirects are never followed, so credentials cannot leak to another host.",
  INVALID_RESPONSE: "INKY returned a response that was not valid JSON.",
};

/** Look up operator guidance for a known INKY / sidecar error code. */
export function guidanceFor(code: string): string | undefined {
  return GUIDANCE[code];
}

/** First 16 hex chars of SHA-256 over a value, for allowlisted server logs (no PII). */
function sha256_16(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    return createHash("sha256").update(raw).digest("hex").slice(0, 16);
  } catch {
    return "unserializable";
  }
}

/**
 * Render any error as the text block a tool returns with isError: true.
 * Upstream `code` and `details` stay server-side only (SEC L1). Server logs
 * allowlist status/code/request id/endpoint plus hashed digests — never raw
 * message or details (which may contain customer PII).
 */
export function formatToolError(error: unknown): string {
  if (error instanceof RequestAbortedError) {
    // Caller gone — not an upstream failure; do not log as an INKY API error.
    return JSON.stringify(
      { error: { source: "inky_mcp", code: "ABORTED", message: error.message } },
      null,
      2,
    );
  }
  if (error instanceof InkyApiError) {
    logger.warn("INKY API error", {
      http_status: error.status,
      code: logSafeErrorCode(error.code),
      request_id: error.requestId,
      endpoint: error.endpoint,
      message_sha256_16: sha256_16(error.message),
      details_sha256_16: sha256_16(error.details),
    });
    const payload: Record<string, unknown> = {
      error: {
        source: "inky_api",
        http_status: error.status,
        message: "INKY API request failed",
        request_id: error.requestId,
      },
    };
    // Stable recovery hint only — never forward raw vendor codes/messages (SEC).
    if (error.code === "POLLED_TOO_SOON") {
      (payload.error as Record<string, unknown>).recovery = "poll_too_soon";
      (payload.error as Record<string, unknown>).hint =
        "Reuse the previous poll_from as updated_since; do not re-read the same first page within 60s.";
    } else if (error.code === "RESPONSE_TOO_LARGE") {
      const err = payload.error as Record<string, unknown>;
      err.message =
        "Upstream response exceeded INKY_MAX_RESPONSE_BYTES before projection.";
      err.recovery = "response_too_large";
      err.hint =
        "Raise INKY_MAX_RESPONSE_BYTES within its supported range (64 KiB–50 MiB). Lowering max_items does not help: it only trims the local projection after the upstream body is already received.";
    }
    return JSON.stringify(payload, null, 2);
  }
  if (error instanceof MissingCredentialsError) {
    return JSON.stringify({ error: { source: "configuration", code: "NO_CREDENTIALS", message: error.message } }, null, 2);
  }
  if (error instanceof RequestRejectedError) {
    return JSON.stringify({ error: { source: "inky_mcp", code: "REQUEST_REJECTED", message: error.message } }, null, 2);
  }
  const message = error instanceof Error ? error.message : String(error);
  return JSON.stringify({ error: { source: "inky_mcp", code: "INTERNAL", message: maskInkyKey(message) } }, null, 2);
}
