import { describe, expect, it } from 'vitest';
import { listToolNames } from '../tools/index.js';
import { connectClient, inkyError, json } from './helpers.js';

const EXPECTED_TOOLS = [
  'inky_status',
  'inky_test_connection',
  'inky_teams_list',
  'inky_teams_find',
  'inky_teams_get',
  'inky_usage_get',
  'inky_usage_history',
  'inky_billable_users_list',
  'inky_messages_search',
  'inky_statistics_get',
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
  'inky_result_types_list',
] as const;

describe('tool registry', () => {
  it(`exposes exactly ${EXPECTED_TOOLS.length} read-only tools`, () => {
    expect(listToolNames().sort()).toEqual([...EXPECTED_TOOLS].sort());
    expect(listToolNames()).not.toContain('inky_navigate');
    expect(listToolNames()).not.toContain('inky_raw_request');
    expect(listToolNames().some((n) => /create|update|delete|remediate|dismiss|batch/i.test(n))).toBe(false);
  });
});

describe('core billing / estate tools', () => {
  it('inky_usage_get returns estate-wide total from first page summary', async () => {
    const t = await connectClient((url) => {
      expect(url.pathname).toBe('/v1/usage');
      return json({
        data_as_of: '2026-12-16',
        summary: { total_billable_mailboxes: 120 },
        teams: [{ team_id: 't1', team_name: 'Acme', billable_mailbox_count: 20, product_skus: ['P'] }],
        pagination: { next_cursor: null, limit: 50 },
      });
    });
    const res = await t.call('inky_usage_get', {});
    expect(res.isError).toBe(false);
    expect(res.json).toMatchObject({
      total_billable_mailboxes_all_teams: 120,
      returned: 1,
      has_more: false,
    });
    await t.close();
  });

  it('inky_usage_history rejects days + date range together', async () => {
    const t = await connectClient(() => json({}));
    const res = await t.call('inky_usage_history', {
      days: 7,
      start_date: '2026-01-01',
      end_date: '2026-01-07',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/either days or start_date/);
    await t.close();
  });

  it('inky_teams_find matches by domain client-side', async () => {
    const t = await connectClient((url) => {
      expect(url.pathname).toBe('/v1/teams');
      return json({
        teams: [
          {
            team_id: 't1',
            kind: 'team',
            parent_teamid: '$org',
            team_label: 'Acme Corp',
            disabled: false,
            created_at: '2024-01-01T00:00:00Z',
            domains: ['acme.com', 'acme.io'],
          },
        ],
        pagination: { next_cursor: null, limit: 999 },
      });
    });
    const res = await t.call('inky_teams_find', { query: 'acme.com' });
    expect(res.isError).toBe(false);
    expect(res.json?.match_count).toBe(1);
    expect((res.json?.matches as Array<{ team_id: string }>)[0].team_id).toBe('t1');
    await t.close();
  });

  it('inky_billable_users_list hits the beta path', async () => {
    const t = await connectClient((url) => {
      expect(url.pathname).toBe('/beta/teams/t1/billable_users');
      return json({
        team_id: 't1',
        usage_date: '2026-12-15',
        final: true,
        billable_count: 2,
        nfr_seats: 0,
        users: [
          { email: 'a@acme.com', display_name: 'A', billable: true },
          { email: 'b@acme.com', display_name: 'B', billable: false, not_billable_reason: 'shared' },
        ],
        pagination: { next_cursor: null, limit: 50 },
      });
    });
    const res = await t.call('inky_billable_users_list', { team_id: 't1' });
    expect(res.isError).toBe(false);
    expect(res.json).toMatchObject({ billable_count: 2, returned: 2 });
    await t.close();
  });

  it('inky_test_connection surfaces permissions without echoing the key', async () => {
    const t = await connectClient((url) => {
      expect(url.pathname).toBe('/v1/me');
      return json({
        teamid: '$org',
        key_prefix: 'inky_ext_TESTKEY0',
        key_type: 'external',
        scope_type: 'org',
        permissions: { messages: ['read'], billable_users: ['read'] },
        status: 'active',
      });
    });
    const res = await t.call('inky_test_connection', {});
    expect(res.isError).toBe(false);
    expect(res.json?.ok).toBe(true);
    expect((res.json?.tools_this_key_can_use as string[])).toContain('inky_messages_search');
    expect((res.json?.tools_this_key_can_use as string[])).toContain('inky_billable_users_list');
    expect(res.text).not.toMatch(/inky_ext_TESTKEY000000000000000000000000abc123/);
    await t.close();
  });

  it('surfaces INKY FORBIDDEN as a structured tool error', async () => {
    const t = await connectClient(() =>
      inkyError(403, 'FORBIDDEN', 'no messages.read', {}, { permission: 'messages.read' }),
    );
    const res = await t.call('inky_messages_search', { team_id: 't1' });
    expect(res.isError).toBe(true);
    expect(res.json).toMatchObject({
      error: { source: 'inky_api', http_status: 403, message: 'INKY API request failed' },
    });
    expect(res.json?.error).not.toHaveProperty('code');
    expect(res.json?.error).not.toHaveProperty('details');
    expect(res.text).not.toContain('no messages.read');
    expect(res.text).not.toContain('"permission"');
    await t.close();
  });
});
