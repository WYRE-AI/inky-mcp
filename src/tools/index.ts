import type { ToolTier } from '../config.js';
import type { ToolDefinition, UntieredToolDefinition } from './common.js';
import { statusTool, testConnectionTool } from './account.js';
import { teamsFindTool, teamsGetTool, teamsListTool } from './teams.js';
import { usageGetTool, usageHistoryTool } from './usage.js';
import { billableUsersListTool } from './billable-users.js';
import { messagesSearchTool } from './messages.js';
import { statisticsTool, threatSummaryTool } from './statistics.js';
import { reportedMailGetTool, reportedMailItemActionsTool, reportedMailListTool } from './reported-mail.js';
import {
  adminsGetTool,
  adminsListTool,
  allowListGetTool,
  allowListListTool,
  blockListGetTool,
  blockListListTool,
  resultTypesTool,
  vipsGetTool,
  vipsListTool,
} from './lists.js';

/**
 * SEC-reviewed tiers (WYREAI-2289). Source of truth also in
 * tiers/inky-tool-tiers.json. Runtime filtering uses these values.
 * PII / message-metadata reads are admin; unclassified tools must not
 * default to admin.
 */
/** SEC-reviewed tier map: tool name → `read` | `admin`. */
export const TOOL_TIERS: Readonly<Record<string, ToolTier>> = {
  inky_status: 'read',
  inky_test_connection: 'admin',
  inky_teams_list: 'read',
  inky_teams_get: 'read',
  inky_teams_find: 'read',
  inky_usage_get: 'read',
  inky_usage_history: 'read',
  inky_billable_users_list: 'admin',
  inky_messages_search: 'admin',
  inky_statistics_get: 'read',
  inky_threat_summary: 'admin',
  inky_reported_mail_list: 'admin',
  inky_reported_mail_get: 'admin',
  inky_reported_mail_item_actions: 'admin',
  inky_allow_list_list: 'admin',
  inky_allow_list_get: 'admin',
  inky_block_list_list: 'admin',
  inky_block_list_get: 'admin',
  inky_vips_list: 'admin',
  inky_vips_get: 'admin',
  inky_admins_list: 'admin',
  inky_admins_get: 'admin',
  inky_result_types_list: 'read',
};

/** Tools that return PII or message metadata; must never be tiered read (WYREAI-2289). */
export const PII_ADMIN_TOOLS = [
  'inky_billable_users_list',
  'inky_reported_mail_list',
  'inky_reported_mail_item_actions',
  'inky_allow_list_list',
  'inky_allow_list_get',
  'inky_block_list_list',
  'inky_block_list_get',
  'inky_vips_list',
  'inky_vips_get',
] as const;

/** v1 read-only tool surface (design-docs/inky-connector.md + billable users). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- heterogeneous schemas in one registry
const UNTIERED: UntieredToolDefinition<any>[] = [
  statusTool,
  testConnectionTool,
  teamsListTool,
  teamsFindTool,
  teamsGetTool,
  usageGetTool,
  usageHistoryTool,
  billableUsersListTool,
  messagesSearchTool,
  statisticsTool,
  threatSummaryTool,
  reportedMailListTool,
  reportedMailGetTool,
  reportedMailItemActionsTool,
  allowListListTool,
  allowListGetTool,
  blockListListTool,
  blockListGetTool,
  vipsListTool,
  vipsGetTool,
  adminsListTool,
  adminsGetTool,
  resultTypesTool,
];

function applyToolTiers(tools: UntieredToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => {
    const tier = TOOL_TIERS[tool.name];
    if (!tier) {
      throw new Error(`Missing SEC tier for tool ${tool.name}; refuse to default to admin.`);
    }
    return { ...tool, tier };
  });
}

/** Full v1 tool registry with SEC tiers applied. */
export const ALL_TOOLS: ToolDefinition[] = applyToolTiers(UNTIERED);

/** Tools enabled for the given Conduit tiers (empty set → no tools). */
export function getTools(enabledTiers?: ReadonlySet<ToolTier>): ToolDefinition[] {
  if (!enabledTiers) return ALL_TOOLS;
  return ALL_TOOLS.filter((t) => enabledTiers.has(t.tier));
}

/** Names of tools enabled for the given Conduit tiers. */
export function listToolNames(enabledTiers?: ReadonlySet<ToolTier>): string[] {
  return getTools(enabledTiers).map((t) => t.name);
}

/** Look up the SEC tier for a tool name. */
export function tierForTool(name: string): ToolTier | undefined {
  return TOOL_TIERS[name];
}
