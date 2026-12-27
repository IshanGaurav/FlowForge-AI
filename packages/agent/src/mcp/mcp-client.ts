import path from 'node:path';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { MCP_OPS_SERVER_ID, MCP_TOOL_NAMES, type McpToolName } from '@flowforge/contracts';
import { isWriteLikeToolName, sanitizeJsonValueForPersistence } from '../security/prompt-defense';
import type { ToolDefinition } from '../types';
import {
  GetCheckStatusInputSchema,
  GetIssueInputSchema,
  ListPullRequestsInputSchema,
  MCP_OPS_MAX_OUTPUT_BYTES,
  SearchIssuesInputSchema,
} from './mcp-ops-server';

const TOOL_INPUT_ZOD_SCHEMAS: Readonly<
  Record<McpToolName, z.ZodObject<Record<string, z.ZodType>>>
> = {
  search_issues: z.object(SearchIssuesInputSchema).strict(),
  get_issue: z.object(GetIssueInputSchema).strict(),
  list_pull_requests: z.object(ListPullRequestsInputSchema).strict(),
  get_check_status: z.object(GetCheckStatusInputSchema).strict(),
};

const SERVER_ALLOWED_TOOL_SET: ReadonlySet<string> = new Set(MCP_TOOL_NAMES);

export class McpPolicyError extends Error {
  readonly code:
    | 'MCP_DISABLED'
    | 'UNTRUSTED_SERVER'
    | 'TOOL_NOT_ALLOWED'
    | 'LIVE_WRITE_APPROVAL_REQUIRED'
    | 'INVALID_TOOL_ARGUMENTS'
    | 'TOOL_OUTPUT_TOO_LARGE'
    | 'TOOL_TIMEOUT'
    | 'TOOL_CALL_FAILED';

  constructor(code: McpPolicyError['code'], message: string) {
    super(message);
    this.name = 'McpPolicyError';
    this.code = code;
  }
}

export interface McpOpsClientOptions {
  readonly serverId: string;
  readonly mcpServerEnabled: boolean;
  readonly workspaceAllowedTools: readonly string[];
  readonly nodeAllowedTools: readonly string[];
  readonly callTimeoutMs?: number;
}

function resolveFixedOpsServerCommand(): { command: string; args: string[] } {
  // Always resolve strictly to FlowForge's own packaged stdio server entry.
  // Never accepts user-supplied or model-supplied executable paths or URLs.
  const compiledEntry = path.resolve(__dirname, 'mcp-ops-server-entry.js');
  if (fs.existsSync(compiledEntry)) {
    return { command: process.execPath, args: [compiledEntry] };
  }
  const tsEntry = path.resolve(__dirname, 'mcp-ops-server-entry.ts');
  const tsxCli = require.resolve('tsx/cli');
  return { command: process.execPath, args: [tsxCli, tsEntry] };
}

/**
 * Genuine Model Context Protocol (MCP) client speaking JSON-RPC over stdio
 * to the fixed trusted `flowforge-ops` MCP server.
 *
 * Security Invariants:
 * 1. Fixed server registry only (`flowforge-ops`).
 * 2. Effective tools = SERVER_ALLOWLIST ∩ workspaceAllowedTools ∩ nodeAllowedTools.
 * 3. Rejects write-like tool names with `LIVE_WRITE_APPROVAL_REQUIRED`.
 * 4. Strictly validates model-supplied arguments via Zod before invoking `callTool`.
 * 5. Bounds output size to 16 KiB and enforces AbortSignal / timeout.
 * 6. Always closes the transport cleanly to prevent orphan child processes.
 */
export class FlowForgeMcpClient {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private readonly effectiveAllowedTools: Set<McpToolName>;
  private readonly callTimeoutMs: number;
  private readonly serverId: string;
  private readonly mcpServerEnabled: boolean;

  constructor(options: McpOpsClientOptions) {
    this.serverId = options.serverId;
    this.mcpServerEnabled = options.mcpServerEnabled;
    this.callTimeoutMs = Math.min(30_000, Math.max(500, options.callTimeoutMs ?? 10_000));

    const wsSet = new Set(options.workspaceAllowedTools);
    const nodeSet = new Set(options.nodeAllowedTools);
    const intersection = new Set<McpToolName>();
    for (const tool of MCP_TOOL_NAMES) {
      if (SERVER_ALLOWED_TOOL_SET.has(tool) && wsSet.has(tool) && nodeSet.has(tool)) {
        intersection.add(tool);
      }
    }
    this.effectiveAllowedTools = intersection;
  }

  getAllowedTools(): readonly McpToolName[] {
    return Array.from(this.effectiveAllowedTools);
  }

  async connect(): Promise<void> {
    if (!this.mcpServerEnabled) {
      throw new McpPolicyError(
        'MCP_DISABLED',
        'MCP server integration is disabled by server config.',
      );
    }
    if (this.serverId !== MCP_OPS_SERVER_ID) {
      throw new McpPolicyError(
        'UNTRUSTED_SERVER',
        `MCP server "${this.serverId}" is not in the trusted server allowlist.`,
      );
    }
    if (this.client) {
      return;
    }

    const { command, args } = resolveFixedOpsServerCommand();
    const transport = new StdioClientTransport({
      command,
      args,
      stderr: 'pipe',
    });
    const client = new Client({
      name: 'flowforge-agent-runtime',
      version: '0.1.0',
    });

    await client.connect(transport);
    this.transport = transport;
    this.client = client;
  }

  async listAuthorizedTools(): Promise<ToolDefinition[]> {
    await this.connect();
    const listed = await this.client!.listTools();
    return listed.tools
      .filter((t) => this.effectiveAllowedTools.has(t.name as McpToolName))
      .map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema:
          t.inputSchema && typeof t.inputSchema === 'object'
            ? (t.inputSchema as Record<string, unknown>)
            : { type: 'object', properties: {} },
      }));
  }

  async callAuthorizedTool(
    toolName: string,
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; output: Record<string, unknown> }> {
    if (isWriteLikeToolName(toolName)) {
      throw new McpPolicyError(
        'LIVE_WRITE_APPROVAL_REQUIRED',
        `Tool "${toolName}" is blocked: Phase 7 agents only have read-only MCP access; external writes require Phase 8 approval.`,
      );
    }

    if (!this.effectiveAllowedTools.has(toolName as McpToolName)) {
      throw new McpPolicyError(
        'TOOL_NOT_ALLOWED',
        `Tool "${toolName}" is not permitted by workspace/node MCP policy.`,
      );
    }

    const schema = TOOL_INPUT_ZOD_SCHEMAS[toolName as McpToolName];
    const parsedArgs = schema.safeParse(rawArgs);
    if (!parsedArgs.success) {
      throw new McpPolicyError(
        'INVALID_TOOL_ARGUMENTS',
        `Tool "${toolName}" arguments failed validation: ${parsedArgs.error.issues[0]?.message ?? 'invalid input'}`,
      );
    }

    await this.connect();

    const timeoutSignal = AbortSignal.timeout(this.callTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    try {
      const response = await this.client!.callTool(
        {
          name: toolName,
          arguments: parsedArgs.data,
        },
        undefined,
        {
          signal: combinedSignal,
          timeout: this.callTimeoutMs,
        },
      );

      if (response.isError) {
        throw new McpPolicyError('TOOL_CALL_FAILED', `MCP tool "${toolName}" reported an error.`);
      }

      const contentArr = Array.isArray(response.content) ? response.content : [];
      const firstText = contentArr.find(
        (c): c is { type: 'text'; text: string } =>
          c !== null &&
          typeof c === 'object' &&
          (c as { type?: unknown }).type === 'text' &&
          typeof (c as { text?: unknown }).text === 'string',
      );
      const rawText = firstText?.text ?? '{}';
      if (Buffer.byteLength(rawText, 'utf8') > MCP_OPS_MAX_OUTPUT_BYTES) {
        throw new McpPolicyError(
          'TOOL_OUTPUT_TOO_LARGE',
          `MCP tool "${toolName}" output exceeded ${MCP_OPS_MAX_OUTPUT_BYTES} bytes.`,
        );
      }

      let parsedOutput: Record<string, unknown>;
      try {
        const json = JSON.parse(rawText);
        parsedOutput =
          json && typeof json === 'object' && !Array.isArray(json)
            ? (sanitizeJsonValueForPersistence(json) as Record<string, unknown>)
            : { value: sanitizeJsonValueForPersistence(json) };
      } catch {
        parsedOutput = { text: String(sanitizeJsonValueForPersistence(rawText)) };
      }

      return { ok: true, output: parsedOutput };
    } catch (err) {
      if (err instanceof McpPolicyError) throw err;
      if (combinedSignal.aborted) {
        throw new McpPolicyError(
          'TOOL_TIMEOUT',
          `MCP tool "${toolName}" timed out or was cancelled.`,
        );
      }
      throw new McpPolicyError('TOOL_CALL_FAILED', `MCP tool "${toolName}" invocation failed.`);
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    if (client) {
      try {
        await client.close();
      } catch {
        // Best-effort close
      }
    }
    if (transport) {
      try {
        await transport.close();
      } catch {
        // Best-effort close
      }
    }
  }
}
