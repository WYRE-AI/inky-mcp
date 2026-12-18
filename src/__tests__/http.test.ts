/**
 * HTTP transport fail-closed auth (gorelo-mcp / foundu-mcp parity).
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import {
  KNOWN_PLACEHOLDER_SECRETS,
  resolveAuthMode,
  resolveListenHost,
  resolveS2sSecret,
  startHttpServer,
  StartupError,
} from '../http.js';
import { signS2sHeader, verifyS2sHeader } from '../s2s-verify.js';
import { json, mockFetch } from './helpers.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DIST_HTTP_JS = resolve(REPO_ROOT, 'dist/http.js');

/** Chunked request body with no Content-Length (exercises streaming overflow). */
function chunkedBody(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

type FetchInitWithDuplex = RequestInit & { duplex: 'half' };

const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const KEY_A = 'inky_ext_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAaaaaaa';
const KEY_B = 'inky_ext_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBbbbbbb';
const ENV_KEY = 'inky_ext_ENVKEYMUSTNOTBEUSED00000000000000000';

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  servers = [];
});

async function start(env: NodeJS.ProcessEnv, route: Parameters<typeof mockFetch>[0] = () => json({})) {
  const mock = mockFetch(route);
  const server = await startHttpServer({
    config: loadConfig(env),
    env: {
      MCP_HTTP_PORT: '0',
      MCP_HTTP_HOST: '127.0.0.1',
      CONDUIT_S2S_SECRET: SECRET,
      INKY_API_KEY: ENV_KEY,
      ...env,
    },
    clientDeps: { fetch: mock.fetch, sleep: async () => undefined },
  });
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, requests: mock.requests };
}

async function mcpClient(base: string, headers: Record<string, string>) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers },
  });
  const client = new Client({ name: 'http-test', version: '0' });
  await client.connect(transport);
  return client;
}

describe('startup guards', () => {
  it('fails closed without a real CONDUIT_S2S_SECRET', () => {
    expect(() => resolveS2sSecret({})).toThrow(StartupError);
    for (const p of KNOWN_PLACEHOLDER_SECRETS) {
      expect(() => resolveS2sSecret({ CONDUIT_S2S_SECRET: p, MCP_ALLOW_INSECURE_DEV: '1' })).toThrow(
        /placeholder/,
      );
    }
    expect(resolveS2sSecret({ MCP_ALLOW_INSECURE_DEV: '1' })).toEqual({ secret: '', insecureDev: true });
    expect(resolveS2sSecret({ CONDUIT_S2S_SECRET: SECRET }).secret).toBe(SECRET);
  });

  it('insecure dev binds loopback; configured secret honors MCP_HTTP_HOST', () => {
    expect(resolveListenHost('', {})).toBe('127.0.0.1');
    expect(resolveListenHost('', { MCP_HTTP_HOST: '0.0.0.0' })).toBe('127.0.0.1');
    expect(resolveListenHost(SECRET, {})).toBe('0.0.0.0');
    expect(resolveListenHost(SECRET, { MCP_HTTP_HOST: '127.0.0.1' })).toBe('127.0.0.1');
  });

  it('AUTH_MODE fails closed for blank, unset, and unrecognized values', () => {
    expect(() => resolveAuthMode({})).toThrow(StartupError);
    expect(() => resolveAuthMode({ AUTH_MODE: '' })).toThrow(/AUTH_MODE/);
    expect(() => resolveAuthMode({ AUTH_MODE: '   ' })).toThrow(/AUTH_MODE/);
    expect(() => resolveAuthMode({ AUTH_MODE: 'process' })).toThrow(/AUTH_MODE/);
    expect(() => resolveAuthMode({ AUTH_MODE: 'standalone' })).toThrow(/AUTH_MODE/);
    // A usable INKY_API_KEY must never silently authorize process mode.
    expect(() => resolveAuthMode({ AUTH_MODE: '', INKY_API_KEY: ENV_KEY })).toThrow(StartupError);
    expect(() => resolveAuthMode({ INKY_API_KEY: ENV_KEY })).toThrow(StartupError);
  });

  it('AUTH_MODE accepts only explicit gateway and env', () => {
    expect(resolveAuthMode({ AUTH_MODE: 'gateway' })).toBe('gateway');
    expect(resolveAuthMode({ AUTH_MODE: 'Gateway' })).toBe('gateway');
    expect(resolveAuthMode({ AUTH_MODE: 'env' })).toBe('env');
    expect(resolveAuthMode({ AUTH_MODE: ' ENV ' })).toBe('env');
  });

  it('refuses to listen when AUTH_MODE is blank even with INKY_API_KEY set', async () => {
    await expect(
      startHttpServer({
        config: loadConfig({ AUTH_MODE: '', INKY_API_KEY: ENV_KEY }),
        env: {
          MCP_HTTP_PORT: '0',
          MCP_HTTP_HOST: '127.0.0.1',
          CONDUIT_S2S_SECRET: SECRET,
          AUTH_MODE: '',
          INKY_API_KEY: ENV_KEY,
        },
      }),
    ).rejects.toThrow(/AUTH_MODE/);
  });

  it('verifies S2S signatures with skew and tamper checks', () => {
    expect(verifyS2sHeader(signS2sHeader(SECRET), SECRET)).toBe(true);
    expect(verifyS2sHeader(signS2sHeader('other-secret'), SECRET)).toBe(false);
    expect(verifyS2sHeader(signS2sHeader(SECRET, Math.floor(Date.now() / 1000) - 3600), SECRET)).toBe(false);
    expect(verifyS2sHeader('garbage', SECRET)).toBe(false);
  });
});

describe('request body limits', () => {
  it('returns 413 for an oversized Content-Length body', async () => {
    const { base } = await start({ AUTH_MODE: 'gateway' });
    const oversized = Buffer.alloc(1024 * 1024 + 1, 0x61);
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-s2s': signS2sHeader(SECRET),
        'x-inky-api-key': KEY_A,
        'x-inky-region': 'us',
      },
      body: oversized,
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { message: 'Request body too large' },
    });
  });

  it('returns 413 for an oversized chunked body (streaming overflow path)', async () => {
    const { base } = await start({ AUTH_MODE: 'gateway' });
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const stream = chunkedBody(Array.from({ length: 20 }, () => chunk)); // 1.25 MiB
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-s2s': signS2sHeader(SECRET),
        'x-inky-api-key': KEY_A,
        'x-inky-region': 'us',
      },
      duplex: 'half',
      body: stream,
    } as FetchInitWithDuplex);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { message: 'Request body too large' },
    });
  });

  it('accepts a within-limit chunked body (not rejected as too large)', async () => {
    const { base } = await start({ AUTH_MODE: 'gateway' });
    const payload = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }));
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-s2s': signS2sHeader(SECRET),
        'x-inky-api-key': KEY_A,
        'x-inky-region': 'us',
      },
      duplex: 'half',
      body: chunkedBody([payload]),
    } as FetchInitWithDuplex);
    expect(res.status).not.toBe(413);
  });
});

describe('dist/http.js entrypoint smoke', () => {
  it('starts a listener under node dist/http.js', async () => {
    // CI runs `npm run build` before tests. Skip when dist is missing (local
    // without a prior build) — never shell out to `npm run build` with a
    // hardcoded cwd (e.g. `/workspace`), which does not exist on GHA runners.
    if (!existsSync(DIST_HTTP_JS)) {
      return;
    }

    const port = 19080 + Math.floor(Math.random() * 1000);
    const child = spawn(process.execPath, [DIST_HTTP_JS], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        MCP_TRANSPORT: 'http',
        MCP_ALLOW_INSECURE_DEV: '1',
        MCP_HTTP_HOST: '127.0.0.1',
        MCP_HTTP_PORT: String(port),
        AUTH_MODE: 'env',
        VITEST: '',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: false,
    });
    const stderr: Buffer[] = [];
    child.stderr?.on('data', (c: Buffer) => stderr.push(c));

    let healthy = false;
    try {
      for (let i = 0; i < 50; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          const res = await fetch(`http://127.0.0.1:${port}/health`);
          if (res.status === 200) {
            healthy = true;
            break;
          }
        } catch {
          // still starting
        }
      }
    } finally {
      child.kill('SIGKILL');
      await Promise.race([
        new Promise<void>((resolveDone) => child.once('exit', () => resolveDone())),
        new Promise<void>((resolveDone) => setTimeout(resolveDone, 2000)),
      ]);
    }
    expect(healthy, `stderr: ${Buffer.concat(stderr).toString()}`).toBe(true);
  }, 15_000);
});

describe('HTTP endpoints', () => {
  it('/health is unauthenticated and exposes no secrets', async () => {
    const { base } = await start({ AUTH_MODE: 'gateway' });
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok', transport: 'http', mode: 'gateway' });
    const text = JSON.stringify(body);
    expect(text).not.toContain(ENV_KEY);
    expect(text).not.toContain(SECRET);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it('rejects /mcp without a valid X-Gateway-S2S header', async () => {
    const { base, requests } = await start({ AUTH_MODE: 'gateway' });
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-inky-api-key': KEY_A },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(requests).toHaveLength(0);
  });

  it('rejects non-POST methods on /mcp', async () => {
    const { base } = await start({ AUTH_MODE: 'gateway' });
    const res = await fetch(`${base}/mcp`, {
      method: 'GET',
      headers: { 'x-gateway-s2s': signS2sHeader(SECRET) },
    });
    expect(res.status).toBe(405);
  });

  it('gateway mode requires X-Inky-Api-Key and never falls back to INKY_API_KEY', async () => {
    const { base, requests } = await start({ AUTH_MODE: 'gateway' });
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-s2s': signS2sHeader(SECRET),
      },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'Missing credentials' });
    expect(requests).toHaveLength(0);
  });

  it('rejects missing X-Inky-Region with 400 before any upstream call', async () => {
    const { base, requests } = await start({ AUTH_MODE: 'gateway' });
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-s2s': signS2sHeader(SECRET),
        'x-inky-api-key': KEY_A,
      },
      body: '{}',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: 'Missing region',
      required: expect.arrayContaining(['X-Inky-Region']),
    });
    expect(requests).toHaveLength(0);
  });

  it('rejects invalid X-Inky-Region with 400', async () => {
    const { base, requests } = await start({ AUTH_MODE: 'gateway' });
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-s2s': signS2sHeader(SECRET),
        'x-inky-api-key': KEY_A,
        'x-inky-region': 'ap',
      },
      body: '{}',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/region/i);
    expect(requests).toHaveLength(0);
  });

  it('rejects blank or whitespace-only X-Inky-Region with 400 (does not default)', async () => {
    const { base, requests } = await start({ AUTH_MODE: 'gateway' });
    for (const region of ['', '   ', '\t']) {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gateway-s2s': signS2sHeader(SECRET),
          'x-inky-api-key': KEY_A,
          'x-inky-region': region,
        },
        body: '{}',
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/region/i);
    }
    expect(requests).toHaveLength(0);
  });

  it('forwards an explicit X-Inky-Region to the matching INKY host', async () => {
    const { base, requests } = await start({ AUTH_MODE: 'gateway' }, () =>
      json({
        teams: [],
        pagination: { next_cursor: null, limit: 50 },
      }),
    );
    const client = await mcpClient(base, {
      'x-gateway-s2s': signS2sHeader(SECRET),
      'x-inky-api-key': KEY_A,
      'x-inky-region': 'us',
      'x-conduit-tool-tiers': 'read,admin',
    });
    const result = await client.callTool({ name: 'inky_teams_list', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(requests.some((r) => r.url.origin === 'https://api.inkyphishfence.com')).toBe(true);
    expect(requests.every((r) => r.url.origin !== 'https://api.eu.inkyphishfence.com')).toBe(true);
    await client.close();
  });

  it('forwards the per-request API key and region to INKY, not the env key', async () => {
    const { base, requests } = await start({ AUTH_MODE: 'gateway' }, () =>
      json({
        teams: [],
        pagination: { next_cursor: null, limit: 50 },
      }),
    );
    const client = await mcpClient(base, {
      'x-gateway-s2s': signS2sHeader(SECRET),
      'x-inky-api-key': KEY_A,
      'x-inky-region': 'eu',
      'x-conduit-tool-tiers': 'read,admin',
    });
    const result = await client.callTool({ name: 'inky_teams_list', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(requests.some((r) => r.headers['x-api-key'] === KEY_A)).toBe(true);
    expect(requests.every((r) => r.headers['x-api-key'] !== ENV_KEY)).toBe(true);
    expect(requests.some((r) => r.url.origin === 'https://api.eu.inkyphishfence.com')).toBe(true);
    const text = JSON.stringify(result);
    expect(text).not.toContain(KEY_A);
    expect(text).not.toContain(SECRET);
    await client.close();
  });

  it('keeps concurrent callers keys and regions separate', async () => {
    const { base, requests } = await start({ AUTH_MODE: 'gateway' }, async (_url, req) => {
      await new Promise((r) => setTimeout(r, req.headers['x-api-key'] === KEY_A ? 40 : 5));
      return json({
        teams: [
          {
            team_id: req.headers['x-api-key'] === KEY_A ? 'team-a' : 'team-b',
            kind: 'team',
            parent_teamid: null,
            team_label: null,
            disabled: false,
            created_at: '',
            domains: [],
          },
        ],
        pagination: { next_cursor: null, limit: 50 },
      });
    });
    const a = await mcpClient(base, {
      'x-gateway-s2s': signS2sHeader(SECRET),
      'x-inky-api-key': KEY_A,
      'x-inky-region': 'eu',
      'x-conduit-tool-tiers': 'read,admin',
    });
    const b = await mcpClient(base, {
      'x-gateway-s2s': signS2sHeader(SECRET),
      'x-inky-api-key': KEY_B,
      'x-inky-region': 'us',
      'x-conduit-tool-tiers': 'read,admin',
    });

    const calls = await Promise.all([
      ...Array.from({ length: 4 }, () => a.callTool({ name: 'inky_teams_list', arguments: {} })),
      ...Array.from({ length: 4 }, () => b.callTool({ name: 'inky_teams_list', arguments: {} })),
    ]);
    const texts = calls.map((c) => (c.content as Array<{ text: string }>)[0].text);
    expect(texts.slice(0, 4).every((t) => t.includes('team-a') && !t.includes('team-b'))).toBe(true);
    expect(texts.slice(4).every((t) => t.includes('team-b') && !t.includes('team-a'))).toBe(true);

    const upstream = requests.filter((r) => r.url.pathname === '/v1/teams');
    expect(upstream).toHaveLength(8);
    for (const r of upstream) {
      if (r.headers['x-api-key'] === KEY_A) expect(r.url.origin).toBe('https://api.eu.inkyphishfence.com');
      else {
        expect(r.headers['x-api-key']).toBe(KEY_B);
        expect(r.url.origin).toBe('https://api.inkyphishfence.com');
      }
    }
    await a.close();
    await b.close();
  });
});
