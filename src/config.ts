/**
 * Static configuration from the process environment.
 *
 * Region selects a fixed INKY origin (us | eu). Free-form base URLs are never
 * accepted. INKY_TEST_BASE_URL is loopback-only for mocked tests.
 *
 * Tool tiers follow Conduit fleet conventions (foundu-mcp): INKY_TOOL_TIERS
 * plus optional X-Conduit-Tool-Tiers narrowing. Ratings are SEC-reviewed
 * (WYREAI-2289); see tiers/inky-tool-tiers.json.
 */

/** Conduit access tiers. v1 tools are all read-only; admin marks sensitive reads. */
/** Conduit access tier for a tool (`read` or `admin`). */
export type ToolTier = 'read' | 'admin';

/** All recognized Conduit tool tiers. */
export const ALL_TIERS: readonly ToolTier[] = ['read', 'admin'];

/**
 * Fleet vocabulary Conduit may put in `X-Conduit-Tool-Tiers` (PermissionTier
 * excluding `none`). Tokens outside this set are rejected in gateway mode.
 * This sidecar only enables `read` | `admin` from that list (`write` is ignored).
 */
export const FLEET_TIER_TOKENS = ['read', 'write', 'admin'] as const;

/** Default: expose every classified tool. Conduit may narrow per request. */
export const DEFAULT_TIERS: readonly ToolTier[] = ['read', 'admin'];

/** Process env var that configures which tool tiers are enabled at startup. */
export const TOOL_TIERS_ENV = 'INKY_TOOL_TIERS';

/** Header Conduit may send to narrow (never widen) enabled tiers for one request. */
export const TOOL_TIERS_HEADER = 'x-conduit-tool-tiers';

/**
 * Parses INKY_TOOL_TIERS. Unset or blank means DEFAULT_TIERS. An unknown
 * value throws so a typo fails loudly at startup.
 */
export function parseToolTiers(raw: string | undefined): ReadonlySet<ToolTier> {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return new Set(DEFAULT_TIERS);
  const tiers = new Set<ToolTier>();
  for (const part of trimmed.split(',')) {
    const value = part.trim().toLowerCase();
    if (!value) continue;
    if (!(ALL_TIERS as readonly string[]).includes(value)) {
      throw new Error(`Invalid ${TOOL_TIERS_ENV} entry "${value}". Allowed: ${ALL_TIERS.join(', ')}.`);
    }
    tiers.add(value as ToolTier);
  }
  if (tiers.size === 0) return new Set(DEFAULT_TIERS);
  return tiers;
}

/**
 * Intersects configured tiers with a per-request header. Unknown or
 * not-configured entries are dropped. A present header that names no
 * configured tier (including empty) yields an empty set.
 * Prefer {@link resolveGatewayToolTiers} in AUTH_MODE=gateway (fail-closed).
 */
export function narrowTiers(configured: ReadonlySet<ToolTier>, header: string | undefined): ReadonlySet<ToolTier> {
  if (header === undefined) return configured;
  const requested = new Set(
    header
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean),
  );
  return new Set(ALL_TIERS.filter((t) => configured.has(t) && requested.has(t)));
}

/** Result of fail-closed gateway tier-header resolution. */
export type GatewayToolTiersResult =
  | { ok: true; tiers: ReadonlySet<ToolTier> }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Gateway-mode tier resolution. Conduit always sends `X-Conduit-Tool-Tiers`
 * for `forwardToolTiers` vendors (empty string = no access, never omitted).
 * Missing header → 400. Blank → empty set (zero tools). Tokens outside the
 * fleet vocabulary (`read`|`write`|`admin`) → 400. Known fleet tokens that
 * this sidecar does not implement (`write`) are ignored when intersecting.
 */
export function resolveGatewayToolTiers(
  configured: ReadonlySet<ToolTier>,
  header: string | undefined,
): GatewayToolTiersResult {
  if (header === undefined) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'Missing tool tiers',
        message:
          'Gateway mode requires the X-Conduit-Tool-Tiers header on every request (Conduit always sends it; omit is not allowed).',
        required: ['X-Conduit-Tool-Tiers'],
      },
    };
  }
  const parts = header
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const unknown = parts.filter((p) => !(FLEET_TIER_TOKENS as readonly string[]).includes(p));
  if (unknown.length > 0) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'Invalid tool tiers',
        message: `X-Conduit-Tool-Tiers contains unknown tier(s): ${unknown.join(', ')}. Allowed: ${FLEET_TIER_TOKENS.join(', ')}.`,
      },
    };
  }
  // Blank / whitespace-only (or only non-implemented fleet tokens like write)
  // → empty set: Conduit's "no access" signal, never the process tier set.
  const tiers = new Set(ALL_TIERS.filter((t) => configured.has(t) && parts.includes(t)));
  return { ok: true, tiers };
}

/** Fixed INKY API origins by region (free-form base URLs are never accepted). */
export const INKY_REGIONS = {
  us: 'https://api.inkyphishfence.com',
  eu: 'https://api.eu.inkyphishfence.com',
} as const;

/** Supported INKY deployment region. */
export type InkyRegion = keyof typeof INKY_REGIONS;

/** Region used when `INKY_REGION` is unset. */
export const DEFAULT_REGION: InkyRegion = 'us';

/** Static server configuration loaded from the process environment. */
export interface ServerConfig {
  defaultRegion: InkyRegion;
  /** Test-only loopback origin (INKY_TEST_BASE_URL). Never set in production. */
  testBaseUrl?: string;
  timeoutMs: number;
  maxRetries: number;
  maxRetryWaitSeconds: number;
  maxResponseBytes: number;
  maxOutputChars: number;
}

/** Thrown when environment configuration is invalid. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Type guard for {@link InkyRegion}. */
export function isInkyRegion(value: string): value is InkyRegion {
  return Object.prototype.hasOwnProperty.call(INKY_REGIONS, value);
}

/**
 * Parse a region string from env or a gateway header.
 * Returns undefined for blank; throws {@link ConfigError} for unknown values.
 */
export function parseRegion(raw: string | undefined, source: string): InkyRegion | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (value === '') return undefined;
  if (!isInkyRegion(value)) {
    throw new ConfigError(
      `${source} must be one of: ${Object.keys(INKY_REGIONS).join(', ')} (got "${raw.trim().slice(0, 20)}"). ` +
        'Use the region your INKY account lives in; a key from one region does not work in the other.',
    );
  }
  return value;
}

/**
 * INKY_TEST_BASE_URL lets mocked tests point at a local mock. Accepted only for
 * plain-http loopback origins so a real API key can never be redirected remotely.
 */
export function parseTestBaseUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConfigError('INKY_TEST_BASE_URL is not a valid URL.');
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new ConfigError('INKY_TEST_BASE_URL is test-only and must be an http:// loopback origin.');
  }
  return url.origin;
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

/** Load {@link ServerConfig} from `env` (defaults to `process.env`). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const region = parseRegion(env.INKY_REGION, 'INKY_REGION');
  return {
    defaultRegion: region ?? DEFAULT_REGION,
    testBaseUrl: parseTestBaseUrl(env.INKY_TEST_BASE_URL),
    timeoutMs: intFromEnv(env, 'INKY_TIMEOUT_MS', 30_000, 1_000, 120_000),
    maxRetries: intFromEnv(env, 'INKY_MAX_RETRIES', 2, 0, 5),
    maxRetryWaitSeconds: intFromEnv(env, 'INKY_MAX_RETRY_WAIT_SECONDS', 30, 0, 300),
    maxResponseBytes: intFromEnv(env, 'INKY_MAX_RESPONSE_BYTES', 5 * 1024 * 1024, 64 * 1024, 50 * 1024 * 1024),
    maxOutputChars: intFromEnv(env, 'INKY_MAX_OUTPUT_CHARS', 60_000, 5_000, 500_000),
  };
}
