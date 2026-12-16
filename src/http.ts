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
 * - AUTH_MODE=gateway: X-Inky-Api-Key (+ optional X-Inky-Region) per
 *   request; no fallback to INKY_API_KEY from the environment.
 */

import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  narrowTiers,
  parseToolTiers,
  TOOL_TIERS_ENV,
  TOOL_TIERS_HEADER,
  type ServerConfig,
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

export class StartupError extends Error {}

export interface HttpOptions {
  config: ServerConfig;
  env?: NodeJS.ProcessEnv;
  clientDeps?: ClientDeps;
}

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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new SyntaxError('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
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

export async function startHttpServer(options: HttpOptions): Promise<HttpServer> {
  const env = options.env ?? process.env;
  const { config, clientDeps } = options;
  const { secret: s2sSecret, insecureDev } = resolveS2sSecret(env);
  if (insecureDev) logger.error(INSECURE_DEV_WARNING);

  const configuredTiers = parseToolTiers(env[TOOL_TIERS_ENV]);
  const host = resolveListenHost(s2sSecret, env);
  const port = resolvePort(env);
  const gatewayMode = (env.AUTH_MODE ?? 'env').trim().toLowerCase() === 'gateway';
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
      const tooLarge = (error as Error).message === 'Request body too large';
      sendJson(res, tooLarge ? 413 : 400, {
        jsonrpc: '2.0',
        error: { code: -32700, message: tooLarge ? 'Request body too large' : 'Parse error' },
        id: null,
      });
      return;
    }

    const requested = tierHeader(req);
    const enabledTiers = narrowTiers(configuredTiers, requested);
    if (requested !== undefined && enabledTiers.size < configuredTiers.size) {
      logger.debug('Tool tiers narrowed by header', {
        configured: [...configuredTiers],
        effective: [...enabledTiers],
      });
    }

    const server = createMcpServer({
      config,
      resolveCredentials: resolver,
      enabledTiers,
      clientDeps,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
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

if (process.env.VITEST !== 'true' && process.env.MCP_TRANSPORT === 'http') {
  const { loadConfig } = await import('./config.js');
  startHttpServer({ config: loadConfig() }).catch((error) => {
    logger.error('Fatal startup error', error);
    process.exit(1);
  });
}
