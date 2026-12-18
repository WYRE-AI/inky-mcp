import { describe, expect, it } from 'vitest';
import { fitToBudget } from '../tools/common.js';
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

  it('inky_usage_history rejects inclusive ranges longer than 365 days', async () => {
    const t = await connectClient(() => json({}));
    const res = await t.call('inky_usage_history', {
      start_date: '2025-01-01',
      end_date: '2026-01-01',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/365 days/);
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

  it('inky_teams_find reports matches omitted by max_results on the final page', async () => {
    const teams = Array.from({ length: 30 }, (_, i) => ({
      team_id: `t${i}`,
      kind: 'team' as const,
      parent_teamid: '$org',
      team_label: `Acme ${i}`,
      disabled: false,
      created_at: '2024-01-01T00:00:00Z',
      domains: ['acme.com'],
    }));
    const t = await connectClient(() =>
      json({
        teams,
        pagination: { next_cursor: null, limit: 999 },
      }),
    );
    const res = await t.call('inky_teams_find', { query: 'acme', max_results: 25 });
    expect(res.isError).toBe(false);
    expect(res.json?.match_count).toBe(25);
    expect(res.json?.scan_complete).toBe(true);
    expect(res.json?.matches_truncated).toBe(true);
    expect(res.json?.matches_omitted_by_max_results).toBe(5);
    expect(res.json?.matches_seen).toBe(30);
    expect(String(res.json?.note)).toMatch(/Returned 25 of 30/);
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

describe('fitToBudget', () => {
  it('withholds poll_from and next_cursor when truncating a page', () => {
    const records = Array.from({ length: 40 }, (_, i) => ({
      record_id: `r${i}`,
      team_id: `t${i}`,
      title: 'x'.repeat(200),
      details: 'y'.repeat(200),
    }));
    const text = fitToBudget(
      {
        returned: 40,
        has_more: true,
        next_cursor: 'cursor-next-page',
        poll_from: '2026-12-18T00:00:00Z',
        records,
      },
      4_000,
    );
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.delivery_incomplete).toBe(true);
    expect(parsed.next_cursor).toBeNull();
    expect(parsed.has_more).toBe(true);
    expect(parsed.poll_from).toBeUndefined();
    expect(parsed.poll_from_withheld).toBe(true);
    expect((parsed.records as unknown[]).length).toBeLessThan(40);
    expect(parsed.returned).toBe((parsed.records as unknown[]).length);
    const delivered = parsed.records as Array<{ team_id: string; record_id: string }>;
    const omitted = parsed.omitted_records as Array<{ team_id: string; record_id: string }>;
    expect(omitted.length).toBeGreaterThan(0);
    expect(omitted[0]).toEqual(
      expect.objectContaining({ team_id: expect.any(String), record_id: expect.any(String) }),
    );
    // Multi-pass trimming must accumulate every dropped id (delivered ∪ omitted = original).
    const allIds = [...delivered, ...omitted].map((r) => `${r.team_id}:${r.record_id}`).sort();
    const originalIds = records.map((r) => `${r.team_id}:${r.record_id}`).sort();
    expect(allIds).toEqual(originalIds);
    expect(new Set(allIds).size).toBe(originalIds.length);
  });

  it('keeps omitted_records identifiers when a single oversized record is trimmed to empty', () => {
    const text = fitToBudget(
      {
        returned: 1,
        has_more: false,
        next_cursor: null,
        poll_from: '2026-12-18T00:00:00Z',
        records: [
          {
            record_id: 'huge-1',
            team_id: 'team-a',
            blob: 'z'.repeat(5_000),
          },
        ],
      },
      500,
    );
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.delivery_incomplete).toBe(true);
    expect(parsed.records ?? []).toEqual([]);
    expect(parsed.omitted_records).toEqual([{ team_id: 'team-a', record_id: 'huge-1' }]);
    expect(parsed.poll_from_withheld).toBe(true);
    expect(text.length).toBeLessThanOrEqual(500);
  });

  it('packs omitted_records within the budget and sets truncated continuation when needed', () => {
    const records = Array.from({ length: 200 }, (_, i) => ({
      record_id: `rec-${String(i).padStart(4, '0')}-${'x'.repeat(40)}`,
      team_id: `team-${String(i).padStart(4, '0')}-${'y'.repeat(40)}`,
      blob: 'z'.repeat(200),
    }));
    const text = fitToBudget(
      {
        returned: records.length,
        has_more: false,
        next_cursor: null,
        poll_from: '2026-12-18T00:00:00Z',
        records,
      },
      1_200,
    );
    expect(text.length).toBeLessThanOrEqual(1_200);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.delivery_incomplete).toBe(true);
    expect(parsed.omitted_count).toBeGreaterThan(0);
    const omitted = (parsed.omitted_records as unknown[]) ?? [];
    if (parsed.omitted_records_truncated === true) {
      expect(omitted.length).toBeLessThan(parsed.omitted_count as number);
      expect(parsed.omitted_records_continuation).toMatch(/smaller limit/i);
    } else {
      expect(omitted.length).toBe(parsed.omitted_count);
    }
  });

  it('caps oversized omitted_records so the serialized result never exceeds the budget', () => {
    // Many long ids: the complete recovery list cannot fit; envelope must truncate
    // with omitted_count while keeping every delivered id under the budget.
    const records = Array.from({ length: 250 }, (_, i) => ({
      record_id: `rec-${String(i).padStart(4, '0')}-${'x'.repeat(120)}`,
      team_id: `team-${String(i).padStart(4, '0')}-${'y'.repeat(120)}`,
      blob: 'z'.repeat(800),
    }));
    const budget = 2_000;
    const text = fitToBudget(
      {
        returned: records.length,
        has_more: false,
        next_cursor: null,
        poll_from: '2026-12-18T00:00:00Z',
        records,
      },
      budget,
    );
    expect(text.length).toBeLessThanOrEqual(budget);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.delivery_incomplete).toBe(true);
    expect(parsed.records ?? []).toEqual([]);
    expect(parsed.omitted_records_truncated).toBe(true);
    expect(parsed.omitted_count).toBe(250);
    const omitted = (parsed.omitted_records as Array<{ team_id: string; record_id: string }>) ?? [];
    expect(omitted.length).toBeGreaterThan(0);
    expect(omitted.length).toBeLessThan(250);
    expect(parsed.omitted_records_continuation).toMatch(/smaller limit/i);
    const originalIds = new Set(records.map((r) => `${r.team_id}\0${r.record_id}`));
    const deliveredKeys = omitted.map((r) => `${r.team_id}\0${r.record_id}`);
    expect(new Set(deliveredKeys).size).toBe(deliveredKeys.length);
    for (const key of deliveredKeys) {
      expect(originalIds.has(key)).toBe(true);
    }
  });

  it('prefers the complete omitted_records envelope when it fits (monotonic)', () => {
    // Each page row alone exceeds the budget. Budget is below the intermediate
    // empty-page+omitted_records+output_truncated size (~5239) so fitRecoveryEnvelope
    // runs, but large enough for the complete 77-id recovery list (~5027).
    // build(total) drops continuation fields and can fit when build(total-1) does not.
    const records = Array.from({ length: 77 }, (_, i) => ({
      record_id: `r${String(i).padStart(4, '0')}`,
      team_id: 't',
      pad: 'p'.repeat(10_000),
    }));
    const budget = 5_200;
    const text = fitToBudget(
      {
        returned: 77,
        has_more: false,
        next_cursor: null,
        poll_from: '2026-12-18T00:00:00Z',
        records,
      },
      budget,
    );
    expect(text.length).toBeLessThanOrEqual(budget);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.delivery_incomplete).toBe(true);
    expect(parsed.records ?? []).toEqual([]);
    expect(parsed.error).toMatchObject({ code: 'OUTPUT_TOO_LARGE' });
    expect(parsed.output_truncated).toBeUndefined();
    const omitted = parsed.omitted_records as Array<{ team_id: string; record_id: string }>;
    expect(omitted).toHaveLength(77);
    expect(parsed.omitted_records_truncated).toBeUndefined();
    expect(parsed.omitted_count).toBe(77);
    expect(omitted.map((r) => r.record_id).sort()).toEqual(records.map((r) => r.record_id).sort());
  });

  it('preserves collection/count summary when a non-records page empties', () => {
    const messages = Array.from({ length: 30 }, (_, i) => ({
      message_id: `m${i}`,
      subject: 's'.repeat(300),
      body: 'b'.repeat(300),
    }));
    const text = fitToBudget(
      {
        returned: 30,
        has_more: true,
        next_cursor: 'cursor-next',
        messages,
      },
      800,
    );
    expect(text.length).toBeLessThanOrEqual(800);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.delivery_incomplete).toBe(true);
    if ((parsed.messages as unknown[] | undefined)?.length === 0 || parsed.messages === undefined) {
      // Terminal envelope: keep which collection overflowed and how many rows were omitted.
      expect(parsed.truncated_field ?? (parsed.output_truncated as { field?: string })?.field).toBe('messages');
      expect(typeof (parsed.omitted_count ?? (parsed.output_truncated as { omitted?: number })?.omitted)).toBe(
        'number',
      );
      expect(
        (parsed.omitted_count ?? (parsed.output_truncated as { omitted?: number })?.omitted) as number,
      ).toBeGreaterThan(0);
    } else {
      expect((parsed.output_truncated as { field?: string }).field).toBe('messages');
      expect((parsed.output_truncated as { omitted?: number }).omitted).toBeGreaterThan(0);
    }
  });

  it('does not rewrite returned when trimming a sibling series (daily_totals)', () => {
    const daily = Array.from({ length: 50 }, (_, i) => ({
      date: `2026-01-${String(i + 1).padStart(2, '0')}`,
      billable_mailbox_count: i,
      pad: 'x'.repeat(80),
    }));
    const teams = [{ team_id: 't1', team_name: 'Acme', daily: [] as unknown[] }];
    const text = fitToBudget(
      {
        returned: 1,
        has_more: false,
        next_cursor: null,
        daily_totals_all_teams: daily,
        teams,
      },
      3_000,
    );
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.delivery_incomplete).toBe(true);
    expect((parsed.output_truncated as { field?: string }).field).toBe('daily_totals_all_teams');
    expect(parsed.returned).toBe(1);
    expect((parsed.teams as unknown[]).length).toBe(1);
  });

  it('returns valid JSON when even an emptied array cannot fit', () => {
    const hugeScalar = 'z'.repeat(2_000);
    const text = fitToBudget({ note: hugeScalar, records: [{ id: '1', blob: hugeScalar }] }, 200);
    expect(() => JSON.parse(text)).not.toThrow();
    const parsed = JSON.parse(text) as { delivery_incomplete?: boolean; error?: { code?: string } };
    expect(parsed.delivery_incomplete).toBe(true);
    expect(parsed.error?.code).toBe('OUTPUT_TOO_LARGE');
  });
});


