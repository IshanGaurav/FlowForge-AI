import { afterEach, describe, expect, it } from 'vitest';
import { FlowForgeMcpClient, McpPolicyError } from '../mcp/mcp-client';

describe('Phase 7 Real MCP Client <-> Stdio Server Protocol (integration)', () => {
  const openClients: FlowForgeMcpClient[] = [];

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop()!;
      await c.close();
    }
  });

  it('performs real MCP initialize, listTools, and read-only tool calls over stdio', async () => {
    const client = new FlowForgeMcpClient({
      serverId: 'flowforge-ops',
      mcpServerEnabled: true,
      workspaceAllowedTools: [
        'search_issues',
        'get_issue',
        'list_pull_requests',
        'get_check_status',
      ],
      nodeAllowedTools: ['search_issues', 'get_issue', 'list_pull_requests', 'get_check_status'],
      callTimeoutMs: 10_000,
    });
    openClients.push(client);

    const tools = await client.listAuthorizedTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_check_status',
      'get_issue',
      'list_pull_requests',
      'search_issues',
    ]);

    const search = await client.callAuthorizedTool('search_issues', {
      repo: 'acme-org/flowforge-demo',
      query: 'lease',
      state: 'open',
      limit: 5,
    });
    expect(search.ok).toBe(true);
    expect(search.output.fixtureMode).toBe(true);
    expect(Number(search.output.count)).toBeGreaterThanOrEqual(1);

    const issue = await client.callAuthorizedTool('get_issue', {
      repo: 'acme-org/flowforge-demo',
      issueNumber: 101,
    });
    expect(issue.output.found).toBe(true);

    const prs = await client.callAuthorizedTool('list_pull_requests', {
      repo: 'acme-org/flowforge-demo',
      state: 'open',
      limit: 5,
    });
    expect(Number(prs.output.count)).toBeGreaterThanOrEqual(1);

    const checks = await client.callAuthorizedTool('get_check_status', {
      repo: 'acme-org/flowforge-demo',
      ref: 'main',
    });
    expect(checks.output.conclusion).toBe('success');
  });

  it('enforces untrusted server rejection, tool allowlist intersection, write refusal, and Zod args validation', async () => {
    const untrusted = new FlowForgeMcpClient({
      serverId: 'evil-shell-server',
      mcpServerEnabled: true,
      workspaceAllowedTools: ['search_issues'],
      nodeAllowedTools: ['search_issues'],
    });
    openClients.push(untrusted);
    await expect(untrusted.connect()).rejects.toMatchObject({ code: 'UNTRUSTED_SERVER' });

    const restricted = new FlowForgeMcpClient({
      serverId: 'flowforge-ops',
      mcpServerEnabled: true,
      workspaceAllowedTools: ['search_issues'],
      nodeAllowedTools: ['search_issues', 'get_issue'],
    });
    openClients.push(restricted);

    // Effective tools = intersection -> only search_issues
    expect(restricted.getAllowedTools()).toEqual(['search_issues']);

    await expect(
      restricted.callAuthorizedTool('get_issue', { repo: 'acme-org/repo', issueNumber: 1 }),
    ).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED' });

    await expect(
      restricted.callAuthorizedTool('github_add_comment', { repo: 'acme-org/repo', body: 'hi' }),
    ).rejects.toMatchObject({ code: 'LIVE_WRITE_APPROVAL_REQUIRED' });

    await expect(
      restricted.callAuthorizedTool('search_issues', { repo: 'not-a-valid-repo-format' }),
    ).rejects.toBeInstanceOf(McpPolicyError);
  });
});
