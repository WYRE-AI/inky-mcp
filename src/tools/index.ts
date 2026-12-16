import type { ToolDefinition } from './common.js';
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

/** v1 read-only tool surface (design-docs/inky-connector.md + billable users). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- heterogeneous schemas in one registry
export const ALL_TOOLS: ToolDefinition<any>[] = [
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

export function getTools(): ToolDefinition[] {
  return ALL_TOOLS;
}

export function listToolNames(): string[] {
  return ALL_TOOLS.map((t) => t.name);
}
