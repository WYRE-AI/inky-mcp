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
 * Jev (TypeSafe jev-latest, 2026-12-16) ratings. Source of truth also in
 * tiers/inky-jev-tiers.json. Runtime filtering uses these values.
 */
export const JEV_TOOL_TIERS: Readonly<Record<string, ToolTier>> = {
  inky_status: 'read',
  inky_test_connection: 'admin',
  inky_teams_list: 'read',
  inky_teams_get: 'read',
  inky_teams_find: 'read',
  inky_usage_get: 'read',
  inky_usage_history: 'read',
  inky_billable_users_list: 'read',
  inky_messages_search: 'admin',
  inky_statistics_get: 'read',
  inky_threat_summary: 'admin',
  inky_reported_mail_list: 'read',
  inky_reported_mail_get: 'admin',
  inky_reported_mail_item_actions: 'read',
  inky_allow_list_list: 'read',
  inky_allow_list_get: 'read',
  inky_block_list_list: 'read',
  inky_block_list_get: 'read',
  inky_vips_list: 'read',
  inky_vips_get: 'read',
  inky_admins_list: 'admin',
  inky_admins_get: 'admin',
  inky_result_types_list: 'read',
};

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

function applyJevTiers(tools: UntieredToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => {
    const tier = JEV_TOOL_TIERS[tool.name];
    if (!tier) {
      throw new Error(`Missing Jev tier for tool ${tool.name}; refuse to default to admin.`);
    }
    return { ...tool, tier };
  });
}

export const ALL_TOOLS: ToolDefinition[] = applyJevTiers(UNTIERED);

/** Tools enabled for the given Conduit tiers (empty set → no tools). */
export function getTools(enabledTiers?: ReadonlySet<ToolTier>): ToolDefinition[] {
  if (!enabledTiers) return ALL_TOOLS;
  return ALL_TOOLS.filter((t) => enabledTiers.has(t.tier));
}

export function listToolNames(enabledTiers?: ReadonlySet<ToolTier>): string[] {
  return getTools(enabledTiers).map((t) => t.name);
}

export function tierForTool(name: string): ToolTier | undefined {
  return JEV_TOOL_TIERS[name];
}
