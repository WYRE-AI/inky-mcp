/**
 * Side-effect-free MCP server factory. Each instance is bound to one
 * credential resolver; in gateway mode a fresh instance is created per HTTP
 * request so callers never share credentials.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { parseToolTiers, type ServerConfig, type ToolTier } from './config.js';
import type { CredentialResolver } from './credentials.js';
import { formatToolError, InkyApiError, logSafeErrorCode, RequestAbortedError } from './errors.js';
import { InkyClient, type ClientDeps } from './client.js';
import { logger } from './utils/logger.js';
import { fitToBudget, type ToolContext } from './tools/common.js';
import { getTools } from './tools/index.js';

/** MCP server name advertised to clients. */
export const SERVER_NAME = 'inky-mcp';
/** MCP server version advertised to clients. */
export const SERVER_VERSION = '0.1.0';

/** Options for {@link createMcpServer}. */
export interface CreateServerOptions {
  config: ServerConfig;
  resolveCredentials: CredentialResolver;
  /** Enabled Conduit tiers for this server instance. Defaults to INKY_TOOL_TIERS. */
  enabledTiers?: ReadonlySet<ToolTier>;
  /** Test hook: inject fetch/sleep into the INKY client. */
  clientDeps?: ClientDeps;
  /** Abort in-flight INKY reads when the HTTP caller disconnects. */
  abortSignal?: AbortSignal;
}

const INSTRUCTIONS =
  'Read-only tools for the INKY Phish Fence External API (v1). Start with inky_test_connection, ' +
  'use inky_usage_get / inky_usage_history for billable mailbox counts, inky_teams_find for estate discovery, ' +
  'then optional beta reads (messages, statistics, reported mail, lists, VIPs, admins, billable users). ' +
  'Message bodies are never available; results are paged with next_cursor. No write or remediation tools. ' +
  'Tool access tiers are SEC-reviewed (read vs admin for PII and message-metadata reads).';

/**
 * Build a fresh MCP server bound to one credential resolver and tool-tier set.
 * In gateway mode, create one instance per HTTP request.
 */
export function createMcpServer(options: CreateServerOptions): McpServer {
  const { config, resolveCredentials, clientDeps, abortSignal } = options;
  const enabledTiers = options.enabledTiers ?? parseToolTiers(process.env.INKY_TOOL_TIERS);
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS, capabilities: { logging: {} } },
  );

  const ctx: ToolContext = {
    config,
    signal: abortSignal,
    client: () =>
      new InkyClient(resolveCredentials(), config, {
        ...clientDeps,
        signal: abortSignal ?? clientDeps?.signal,
      }),
  };

  for (const tool of getTools(enabledTiers)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          title: tool.title,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        _meta: {
          'wyre/tier': tool.tier,
        },
      },
      async (args: Record<string, unknown>): Promise<CallToolResult> => {
        const started = Date.now();
        try {
          const result = await tool.handler(args, ctx);
          logger.debug('Tool call ok', { tool: tool.name, tier: tool.tier, ms: Date.now() - started });
          return { content: [{ type: 'text', text: fitToBudget(result, config.maxOutputChars) }] };
        } catch (error) {
          if (error instanceof RequestAbortedError) {
            logger.debug('Tool call aborted', { tool: tool.name, tier: tool.tier, ms: Date.now() - started });
            return { content: [{ type: 'text', text: formatToolError(error) }], isError: true };
          }
          const rawCode =
            error instanceof InkyApiError
              ? error.code
              : (error as Error)?.name?.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
          logger.warn('Tool call failed', {
            tool: tool.name,
            tier: tool.tier,
            code: logSafeErrorCode(rawCode),
            ms: Date.now() - started,
          });
          return { content: [{ type: 'text', text: formatToolError(error) }], isError: true };
        }
      },
    );
  }

  return server;
}
