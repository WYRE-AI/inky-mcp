import { z } from 'zod';
import { buildPath } from '../client.js';
import { compact, cursorSchema, defineUntieredTool, limitSchema, pageInfo, teamIdSchema, type Pagination } from './common.js';

interface BillableUser {
  email?: string | null;
  display_name?: string | null;
  billable?: boolean | null;
  not_billable_reason?: string | null;
  [key: string]: unknown;
}

interface BillableUsersResponse {
  team_id: string;
  usage_date?: string | null;
  read_at?: string | null;
  final?: boolean;
  pending_reason?: string | null;
  billing_basis?: string | null;
  billable_count?: number | null;
  nfr_seats?: number | null;
  users: BillableUser[];
  pagination: Pagination;
}

/** MCP tool: `billableUsersListTool`. */
export const billableUsersListTool = defineUntieredTool({
  name: 'inky_billable_users_list',
  title: 'List INKY billable users',
  domain: 'usage',
  description:
    "Named users behind one team's billable mailbox count (GET /beta/teams/{team_id}/billable_users; needs billable_users.read). " +
    'Default is the latest nightly billing snapshot; as_of=live is the console "Live now" directory reading (NFR seats not applied). ' +
    'Reconcile emails with PSA contacts; prefer inky_usage_get for estate-wide seat totals without PII.',
  inputSchema: {
    team_id: teamIdSchema.describe("A team id (kind 'team'). Organization nodes are not supported for billable users."),
    as_of: z
      .enum(['snapshot', 'live'])
      .optional()
      .describe("Reading: 'snapshot' (default, nightly bill) or 'live' (current directory; rate-limited)."),
    cursor: cursorSchema,
    limit: limitSchema(999, 50),
  },
  handler: async (args, ctx) => {
    const res = await ctx.client().get<BillableUsersResponse>(
      buildPath`/beta/teams/${['team_id', args.team_id]}/billable_users`,
      {
        as_of: args.as_of === 'live' ? 'live' : undefined,
        cursor: args.cursor,
        limit: args.limit,
      },
    );
    const d = res.data;
    const users = d.users ?? [];
    return {
      team_id: d.team_id,
      usage_date: d.usage_date ?? null,
      read_at: d.read_at ?? null,
      final: d.final ?? null,
      pending_reason: d.pending_reason ?? null,
      billing_basis: d.billing_basis ?? null,
      billable_count: d.billable_count ?? null,
      nfr_seats: d.nfr_seats ?? null,
      ...pageInfo(d.pagination, users.length),
      users: users.map((u) =>
        compact({
          email: u.email,
          display_name: u.display_name,
          billable: u.billable,
          not_billable_reason: u.not_billable_reason,
        }),
      ),
      note: 'Contains mailbox identities (PII). Prefer inky_usage_get for aggregate seat counts.',
    };
  },
});
