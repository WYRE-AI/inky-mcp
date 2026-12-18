/**
 * Per-call credential resolution.
 *
 * - stdio / AUTH_MODE=env: INKY_API_KEY from the environment.
 * - AUTH_MODE=gateway: X-Inky-Api-Key (+ optional X-Inky-Region) per request;
 *   never falls back to the environment key.
 */

import type { IncomingHttpHeaders } from 'node:http';
import { INKY_REGIONS, parseRegion, type InkyRegion, type ServerConfig } from './config.js';
import { MissingCredentialsError } from './errors.js';

/** Credentials for one INKY API call (key never logged). */
export interface InkyCredentials {
  /** INKY API key, sent as X-API-Key. Undefined only for unauthenticated calls such as /v1/status. */
  apiKey?: string;
  /** Validated origin of the INKY API for this caller. */
  baseUrl: string;
  region: InkyRegion | 'test';
}

/** Lazy resolver used by the MCP server for each tool call. */
export type CredentialResolver = () => InkyCredentials;

/** Gateway header carrying the tenant INKY API key (Node lowercases names). */
export const GATEWAY_API_KEY_HEADER = 'x-inky-api-key';
/** Optional gateway header selecting `us` or `eu`. */
export const GATEWAY_REGION_HEADER = 'x-inky-region';

const API_KEY_PATTERN = /^[\x21-\x7e]{8,512}$/;

/** Reject keys that could not be valid header values (whitespace, control characters, absurd length). */
export function normaliseApiKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === '') return undefined;
  if (!API_KEY_PATTERN.test(value)) {
    throw new MissingCredentialsError(
      'The INKY API key is malformed (expected 8-512 printable characters without spaces). Copy it again from the INKY console.',
    );
  }
  return value;
}

/**
 * Resolve the INKY origin for a call. Prefers `testBaseUrl` when set;
 * otherwise uses the requested or default region from {@link INKY_REGIONS}.
 */
export function resolveBaseUrl(
  config: ServerConfig,
  requestedRegion?: InkyRegion,
): { baseUrl: string; region: InkyRegion | 'test' } {
  if (config.testBaseUrl) return { baseUrl: config.testBaseUrl, region: 'test' };
  const region = requestedRegion ?? config.defaultRegion;
  return { baseUrl: INKY_REGIONS[region], region };
}

/** stdio / AUTH_MODE=env: read the key from the environment at call time. */
export function envCredentialResolver(config: ServerConfig, env: NodeJS.ProcessEnv = process.env): CredentialResolver {
  return () => {
    const { baseUrl, region } = resolveBaseUrl(config);
    return { apiKey: normaliseApiKey(env.INKY_API_KEY), baseUrl, region };
  };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** True when the header was supplied (including blank / whitespace-only). */
function headerPresent(value: string | string[] | undefined): boolean {
  return value !== undefined;
}

/** Result of extracting gateway credentials from request headers. */
export type GatewayCredentialResult =
  | { ok: true; credentials: InkyCredentials }
  | { ok: false; status: number; body: Record<string, unknown> };

/** Extract and validate gateway credentials from one HTTP request's headers. */
export function gatewayCredentialsFromHeaders(headers: IncomingHttpHeaders, config: ServerConfig): GatewayCredentialResult {
  let apiKey: string | undefined;
  try {
    apiKey = normaliseApiKey(headerValue(headers[GATEWAY_API_KEY_HEADER]));
  } catch (error) {
    return {
      ok: false,
      status: 401,
      body: { error: 'Invalid credentials', message: (error as Error).message, required: ['X-Inky-Api-Key'] },
    };
  }
  if (!apiKey) {
    return {
      ok: false,
      status: 401,
      body: {
        error: 'Missing credentials',
        message: 'Gateway mode requires the X-Inky-Api-Key header on every request.',
        required: ['X-Inky-Api-Key'],
        optional: ['X-Inky-Region (us | eu)'],
      },
    };
  }
  try {
    const regionHeader = headers[GATEWAY_REGION_HEADER];
    // Present-but-blank must not fall through to the configured default region:
    // that can send a tenant key to the wrong INKY origin. Omit the header to
    // default; send us|eu explicitly when selecting a region.
    if (headerPresent(regionHeader) && headerValue(regionHeader) === undefined) {
      return {
        ok: false,
        status: 400,
        body: {
          error: 'Invalid region',
          message:
            'X-Inky-Region was supplied but empty. Omit the header to use the configured default, or send us or eu.',
        },
      };
    }
    const region = parseRegion(headerValue(regionHeader), 'X-Inky-Region');
    const { baseUrl, region: resolvedRegion } = resolveBaseUrl(config, region);
    return { ok: true, credentials: { apiKey, baseUrl, region: resolvedRegion } };
  } catch (error) {
    return { ok: false, status: 400, body: { error: 'Invalid region', message: (error as Error).message } };
  }
}

/** Resolver for a single gateway request: credentials are fixed for this server instance. */
export function fixedCredentialResolver(credentials: InkyCredentials): CredentialResolver {
  const frozen = Object.freeze({ ...credentials });
  return () => frozen;
}
