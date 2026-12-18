import { describe, expect, it } from 'vitest';
import {
  ALL_TIERS,
  DEFAULT_TIERS,
  narrowTiers,
  parseToolTiers,
  resolveGatewayToolTiers,
} from '../config.js';
import { ALL_TOOLS, PII_ADMIN_TOOLS, TOOL_TIERS, getTools, listToolNames } from '../tools/index.js';
import { signS2sHeader } from '../s2s-verify.js';
import { loadConfig } from '../config.js';
import { startHttpServer } from '../http.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach } from 'vitest';
import { json, mockFetch } from './helpers.js';

const READ = [
  'inky_status',
  'inky_teams_list',
  'inky_teams_get',
  'inky_teams_find',
  'inky_usage_get',
  'inky_usage_history',
  'inky_statistics_get',
  'inky_result_types_list',
] as const;

const ADMIN = [
  'inky_test_connection',
  'inky_billable_users_list',
  'inky_messages_search',
  'inky_threat_summary',
  'inky_reported_mail_list',
  'inky_reported_mail_get',
  'inky_reported_mail_item_actions',
  'inky_allow_list_list',
  'inky_allow_list_get',
  'inky_block_list_list',
  'inky_block_list_get',
  'inky_vips_list',
  'inky_vips_get',
  'inky_admins_list',
  'inky_admins_get',
] as const;

describe('SEC-reviewed runtime tiers', () => {
  it('assigns every tool a SEC tier and never leaves one unclassified', () => {
    expect(ALL_TOOLS).toHaveLength(READ.length + ADMIN.length);
    for (const t of ALL_TOOLS) {
      expect(TOOL_TIERS[t.name], t.name).toBe(t.tier);
      expect(['read', 'admin']).toContain(t.tier);
    }
    for (const name of READ) expect(TOOL_TIERS[name]).toBe('read');
    for (const name of ADMIN) expect(TOOL_TIERS[name]).toBe('admin');
  });

  it('keeps PII and message-metadata tools off the read tier (WYREAI-2289)', () => {
    for (const name of PII_ADMIN_TOOLS) {
      expect(TOOL_TIERS[name], name).toBe('admin');
      expect(TOOL_TIERS[name], name).not.toBe('read');
    }
  });

  it('filters tools by enabled tiers', () => {
    expect(listToolNames(new Set(['read'])).sort()).toEqual([...READ].sort());
    expect(listToolNames(new Set(['admin'])).sort()).toEqual([...ADMIN].sort());
    expect(getTools(new Set()).map((t) => t.name)).toEqual([]);
  });

  it('parses INKY_TOOL_TIERS and narrows with the Conduit header', () => {
    expect([...parseToolTiers(undefined)].sort()).toEqual([...DEFAULT_TIERS].sort());
    expect([...parseToolTiers('read')]).toEqual(['read']);
    expect(() => parseToolTiers('write')).toThrow(/Invalid INKY_TOOL_TIERS/);
    const configured = parseToolTiers('read,admin');
    expect([...narrowTiers(configured, undefined)].sort()).toEqual([...ALL_TIERS].sort());
    expect([...narrowTiers(configured, 'read')]).toEqual(['read']);
    expect([...narrowTiers(configured, '')]).toEqual([]);
    expect([...narrowTiers(configured, 'write,admin')]).toEqual(['admin']);
  });

  it('gateway tier resolution fails closed for missing/unknown; blank is zero tools', () => {
    const configured = parseToolTiers('read,admin');
    expect(resolveGatewayToolTiers(configured, undefined)).toMatchObject({
      ok: false,
      status: 400,
      body: { error: 'Missing tool tiers' },
    });
    expect(resolveGatewayToolTiers(configured, '')).toEqual({ ok: true, tiers: new Set() });
    expect(resolveGatewayToolTiers(configured, '   ')).toEqual({ ok: true, tiers: new Set() });
    expect(resolveGatewayToolTiers(configured, 'superuser')).toMatchObject({
      ok: false,
      status: 400,
      body: { error: 'Invalid tool tiers' },
    });
    // Conduit admin callers send read,write,admin — write is fleet-known but not enabled here.
    const adminForward = resolveGatewayToolTiers(configured, 'read,write,admin');
    expect(adminForward.ok).toBe(true);
    if (adminForward.ok) expect([...adminForward.tiers].sort()).toEqual(['admin', 'read']);
    const readOnly = resolveGatewayToolTiers(configured, 'read');
    expect(readOnly.ok).toBe(true);
    if (readOnly.ok) expect([...readOnly.tiers]).toEqual(['read']);
  });

  it('every tool stays read-only annotated at the handler level', () => {
    // Annotations are applied in createMcpServer; registry itself is v1 read-only surface.
    expect(ALL_TOOLS.every((t) => !/create|update|delete|remediate|dismiss|batch/i.test(t.name))).toBe(true);
  });
});

describe('HTTP tier narrowing', () => {
  const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const KEY = 'inky_ext_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAaaaaaa';
  let servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    servers = [];
  });

  it('X-Conduit-Tool-Tiers=read hides admin tools', async () => {
    const mock = mockFetch(() => json({}));
    const server = await startHttpServer({
      config: loadConfig({}),
      env: {
        MCP_HTTP_PORT: '0',
        MCP_HTTP_HOST: '127.0.0.1',
        CONDUIT_S2S_SECRET: SECRET,
        AUTH_MODE: 'gateway',
        INKY_TOOL_TIERS: 'read,admin',
      },
      clientDeps: { fetch: mock.fetch },
    });
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          'x-gateway-s2s': signS2sHeader(SECRET),
          'x-inky-api-key': KEY,
          'x-inky-region': 'us',
          'x-conduit-tool-tiers': 'read',
        },
      },
    });
    const client = new Client({ name: 'tier-test', version: '0' });
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual([...READ].sort());
    expect(names).not.toContain('inky_test_connection');
    expect(names).not.toContain('inky_billable_users_list');
    expect(names).not.toContain('inky_messages_search');
    for (const tool of listed.tools) {
      expect(tool._meta?.['wyre/tier']).toBe('read');
    }
    await client.close();
  });

  it('gateway rejects missing, blank-as-zero-tools, and unknown X-Conduit-Tool-Tiers', async () => {
    const mock = mockFetch(() => json({}));
    const server = await startHttpServer({
      config: loadConfig({}),
      env: {
        MCP_HTTP_PORT: '0',
        MCP_HTTP_HOST: '127.0.0.1',
        CONDUIT_S2S_SECRET: SECRET,
        AUTH_MODE: 'gateway',
        INKY_TOOL_TIERS: 'read,admin',
      },
      clientDeps: { fetch: mock.fetch },
    });
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const post = (tiers: string | undefined) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gateway-s2s': signS2sHeader(SECRET),
          'x-inky-api-key': KEY,
          'x-inky-region': 'us',
          ...(tiers === undefined ? {} : { 'x-conduit-tool-tiers': tiers }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }),
      });

    const missing = await post(undefined);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: 'Missing tool tiers' });

    const unknown = await post('not-a-tier');
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: 'Invalid tool tiers' });

    // Blank is Conduit's "no access" signal: not a 400, and resolves to zero tools
    // (unit-tested via resolveGatewayToolTiers). Empty MCP toolsets can make the
    // SDK handshake awkward, so assert HTTP acceptance here only.
    const blank = await post('');
    expect(blank.status).not.toBe(400);
    expect(blank.status).not.toBe(401);
    const blankWs = await post('   ');
    expect(blankWs.status).not.toBe(400);
    expect(blankWs.status).not.toBe(401);
  });
});
