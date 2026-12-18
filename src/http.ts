/**
 * Streamable HTTP transport (stateless), WYRE sidecar conventions
 * (gorelo-mcp / foundu-mcp):
 *
 * - POST /mcp: one fresh MCP server + transport per request
 *   (sessionIdGenerator: undefined, enableJsonResponse: true).
 * - GET /health: unauthenticated liveness; never reads credentials.
 * - Startup fails closed without a real CONDUIT_S2S_SECRET unless
 *   MCP_ALLOW_INSECURE_DEV=1 (then loopback bind only). Placeholders
 *   are always refused. The secret value is never logged.
 * - AUTH_MODE must be set explicitly for HTTP: `gateway` (X-Inky-* per
 *   request; no INKY_API_KEY fallback) or `env` (process key). Blank,
 *   unset, or unrecognized values refuse to listen.
 */

import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  narrowTiers,
  parseToolTiers,
  resolveGatewayToolTiers,
  TOOL_TIERS_ENV,
  TOOL_TIERS_HEADER,
  type ServerConfig,
  type ToolTier,
} from './config.js';
import {
  envCredentialResolver,
  fixedCredentialResolver,
  gatewayCredentialsFromHeaders,
  type CredentialResolver,
} from './credentials.js';
import type { ClientDeps } from './client.js';
import { logger } from './utils/logger.js';
import { S2S_HEADER, verifyS2sHeader } from './s2s-verify.js';
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from './server.js';

/** Public example values. A copied placeholder must never verify as a real secret. */
export const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'replace-with-a-real-secret',
  'your-s2s-secret',
  'your-secret',
  'changeme',
  'change-me',
  'placeholder',
  'secret',
  'example',
  'replace-me',
  's2s-secret',
]);

const LOOPBACK_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;

/** Thrown when HTTP server configuration refuses to start. */
export class StartupError extends Error {}

/** Options for {@link startHttpServer}. */
export interface HttpOptions {
  config: ServerConfig;
  env?: NodeJS.ProcessEnv;
  clientDeps?: ClientDeps;
}

/** Whether `host` is a loopback address (127.0.0.0/8, ::1, localhost). */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.+)\]$/, '$1');
  if (normalized === 'localhost' || normalized === '::1') return true;
  const bare = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized;
  const parts = bare.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255) && parts[0] === '127';
}

const MISSING_S2S_SECRET_ERROR =
  'Refusing to start HTTP transport: CONDUIT_S2S_SECRET is empty. ' +
  'Set CONDUIT_S2S_SECRET, or set MCP_ALLOW_INSECURE_DEV=1 for local development only.';

const PLACEHOLDER_S2S_SECRET_ERROR =
  'Refusing to start HTTP transport: CONDUIT_S2S_SECRET is a known placeholder. ' +
  'Generate a secret with `openssl rand -hex 32` and set CONDUIT_S2S_SECRET to that value. ' +
  'MCP_ALLOW_INSECURE_DEV does not bypass a placeholder secret.';

const INSECURE_DEV_WARNING =
  'SECURITY WARNING: CONDUIT_S2S_SECRET is empty and MCP_ALLOW_INSECURE_DEV=1. ' +
  'HTTP /mcp is not enforcing X-Gateway-S2S and is limited to loopback (127.0.0.1). ' +
  'Do not use this outside local development.';

/**
 * Secret for X-Gateway-S2S on /mcp. Empty is fail-closed unless
 * MCP_ALLOW_INSECURE_DEV=1. A known placeholder always refuses.
 */
export function resolveS2sSecret(env: NodeJS.ProcessEnv = process.env): { secret: string; insecureDev: boolean } {
  const secret = (env.CONDUIT_S2S_SECRET ?? '').trim();
  if (secret && KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase())) {
    throw new StartupError(PLACEHOLDER_S2S_SECRET_ERROR);
  }
  if (secret) return { secret, insecureDev: false };
  if (env.MCP_ALLOW_INSECURE_DEV === '1') return { secret: '', insecureDev: true };
  throw new StartupError(MISSING_S2S_SECRET_ERROR);
}

/** No secret (insecure-dev) always binds 127.0.0.1. Configured secret honors MCP_HTTP_HOST (default 0.0.0.0). */
export function resolveListenHost(s2sSecret: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.MCP_HTTP_HOST ?? '').trim();
  if (s2sSecret) return configured || '0.0.0.0';
  if (configured && !isLoopbackHost(configured)) {
    logger.error(
      `WARNING: MCP_HTTP_HOST=${configured} is not a loopback address. ` +
        'MCP_ALLOW_INSECURE_DEV=1 without CONDUIT_S2S_SECRET cannot listen there. ' +
        `Binding ${LOOPBACK_HOST} only.`,
    );
  }
  return LOOPBACK_HOST;
}

export function resolvePort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MCP_HTTP_PORT ?? env.PORT ?? '8080';
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new StartupError(`Invalid MCP_HTTP_PORT/PORT: ${raw}`);
  }
  return port;
}

/** Supported HTTP credential authority modes (fail-closed; no silent default). */
export type AuthMode = 'gateway' | 'env';

const UNSUPPORTED_AUTH_MODE_ERROR =
  'Refusing to start HTTP transport: AUTH_MODE must be explicitly set to "gateway" or "env". ' +
  'Blank, unset, or unrecognized values are rejected so a stray INKY_API_KEY cannot silently switch to process authority.';

/**
 * Resolve HTTP `AUTH_MODE`. Only `gateway` and `env` are accepted.
 * Blank, unset, or unrecognized values throw {@link StartupError} before listen.
 */
export function resolveAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  const raw = env.AUTH_MODE;
  if (raw === undefined) {
    throw new StartupError(UNSUPPORTED_AUTH_MODE_ERROR);
  }
  const mode = raw.trim().toLowerCase();
  if (mode === 'gateway' || mode === 'env') return mode;
  throw new StartupError(UNSUPPORTED_AUTH_MODE_ERROR);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

class BodyTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'BodyTooLargeError';
  }
}

/**
 * Read and parse a JSON request body with a hard byte cap.
 * Uses `destroyOnReturn: false` so an oversize throw does not destroy the
 * socket before the caller can send HTTP 413.
 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new BodyTooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  // Node Readable async iterators destroy on throw by default; keep the socket
  // alive until the handler has flushed the 413 response.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** Raw tier header if present (even empty, which narrows to no tools); undefined if absent. */
function tierHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers[TOOL_TIERS_HEADER];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join(',') : raw;
}

/**
 * Start the Streamable HTTP MCP listener (`/mcp` + `/health`).
 * Fail-closed without a real `CONDUIT_S2S_SECRET` unless insecure-dev.
 */
export async function startHttpServer(options: HttpOptions): Promise<HttpServer> {
  const env = options.env ?? process.env;
  const { config, clientDeps } = options;
  const { secret: s2sSecret, insecureDev } = resolveS2sSecret(env);
  if (insecureDev) logger.error(INSECURE_DEV_WARNING);

  const configuredTiers = parseToolTiers(env[TOOL_TIERS_ENV]);
  const host = resolveListenHost(s2sSecret, env);
  const port = resolvePort(env);
  const authMode = resolveAuthMode(env);
  const gatewayMode = authMode === 'gateway';
  const envResolver: CredentialResolver = envCredentialResolver(config, env);

  const httpServer = createHttpServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'Bad request' });
      return;
    }

    if (url.pathname === '/health' || url.pathname === '/healthz') {
      sendJson(res, 200, {
        status: 'ok',
        server: SERVER_NAME,
        version: SERVER_VERSION,
        transport: 'http',
        mode: gatewayMode ? 'gateway' : 'standalone',
        credentials: { configured: Boolean(env.INKY_API_KEY) },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (url.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'Not found', endpoints: ['/mcp', '/health'] });
      return;
    }

    if (s2sSecret && !verifyS2sHeader(headerValue(req.headers[S2S_HEADER]), s2sSecret)) {
      sendJson(res, 401, {
        error:
          'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
      });
      return;
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed: this stateless server accepts POST /mcp only.' },
        id: null,
      });
      return;
    }

    let resolver: CredentialResolver = envResolver;
    if (gatewayMode) {
      const result = gatewayCredentialsFromHeaders(req.headers, config);
      if (!result.ok) {
        sendJson(res, result.status, result.body);
        return;
      }
      resolver = fixedCredentialResolver(result.credentials);
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        res.once('finish', () => {
          req.destroy();
        });
        sendJson(res, 413, {
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Request body too large' },
          id: null,
        });
        return;
      }
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error' },
        id: null,
      });
      return;
    }

    const requested = tierHeader(req);
    let enabledTiers: ReadonlySet<ToolTier>;
    if (gatewayMode) {
      // Fail-closed: Conduit always sends X-Conduit-Tool-Tiers (empty = no
      // access). Missing / unknown must not fall back to the process tier set.
      const resolved = resolveGatewayToolTiers(configuredTiers, requested);
      if (!resolved.ok) {
        sendJson(res, resolved.status, resolved.body);
        return;
      }
      enabledTiers = resolved.tiers;
    } else {
      enabledTiers = narrowTiers(configuredTiers, requested);
    }
    if (requested !== undefined && enabledTiers.size < configuredTiers.size) {
      logger.debug('Tool tiers narrowed by header', {
        configured: [...configuredTiers],
        effective: [...enabledTiers],
      });
    }

    // Cancel in-flight INKY reads/retries when the caller disconnects before
    // the response finishes — do not keep consuming the tenant's upstream budget.
    const requestAbort = new AbortController();
    let responseFinished = false;
    res.once('finish', () => {
      responseFinished = true;
    });
    const abortIfCallerGone = () => {
      if (!responseFinished && !requestAbort.signal.aborted) {
        requestAbort.abort();
      }
    };

    const server = createMcpServer({
      config,
      resolveCredentials: resolver,
      enabledTiers,
      clientDeps,
      abortSignal: requestAbort.signal,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    req.on('close', abortIfCallerGone);
    res.on('close', () => {
      abortIfCallerGone();
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      logger.error('MCP transport error', { error: (error as Error).message });
      sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const address = httpServer.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  logger.info(`INKY MCP server listening on http://${host}:${boundPort}/mcp`, {
    s2sEnforced: s2sSecret !== '',
    mode: gatewayMode ? 'gateway' : 'standalone',
    regionDefault: config.defaultRegion,
  });
  return httpServer;
}
