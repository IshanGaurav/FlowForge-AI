import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export const MCP_OPS_MAX_OUTPUT_BYTES = 16_384;

export interface FixtureIssue {
  readonly number: number;
  readonly repository: string;
  readonly title: string;
  readonly body: string;
  readonly state: 'open' | 'closed';
  readonly labels: readonly string[];
}

export interface FixturePullRequest {
  readonly number: number;
  readonly repository: string;
  readonly title: string;
  readonly state: 'open' | 'closed';
  readonly author: string;
  readonly headRef: string;
}

export interface FixtureCheckRun {
  readonly name: string;
  readonly status: 'completed' | 'in_progress';
  readonly conclusion: 'success' | 'failure' | 'neutral';
}

const DEFAULT_ISSUES: readonly FixtureIssue[] = [
  {
    number: 101,
    repository: 'acme-org/flowforge-demo',
    title: 'Worker lease timeout causes duplicate retry log',
    body: 'Under heavy load the worker heartbeat expires and scheduler logs a lease_lost event before retrying cleanly.',
    state: 'open',
    labels: ['bug', 'reliability'],
  },
  {
    number: 102,
    repository: 'acme-org/flowforge-demo',
    title: 'SSE stream heartbeat documentation needs tuning notes',
    body: 'Add documentation clarifying SSE_HEARTBEAT_INTERVAL_MS and proxy buffering headers.',
    state: 'open',
    labels: ['documentation'],
  },
  {
    number: 103,
    repository: 'acme-org/flowforge-demo',
    title: 'Slow query p95 latency regression on workflow_runs list',
    body: 'Observing p95 latency spike above 800ms on large workspace histories due to missing sort alignment.',
    state: 'open',
    labels: ['performance'],
  },
  {
    number: 104,
    repository: 'acme-org/flowforge-demo',
    title: 'Potential SSRF bypass via IPv4-mapped IPv6 redirect target',
    body: 'Security audit requested verifying that IPv4-mapped IPv6 loopback addresses are blocked before TLS connect.',
    state: 'open',
    labels: ['security'],
  },
  {
    number: 105,
    repository: 'acme-org/flowforge-demo',
    title: 'Duplicate of #101: Lease expiration retries twice',
    body: 'Same behavior already reported in #101.',
    state: 'open',
    labels: ['duplicate'],
  },
];

const DEFAULT_PRS: readonly FixturePullRequest[] = [
  {
    number: 201,
    repository: 'acme-org/flowforge-demo',
    title: 'Add credential vault AAD check regression tests',
    state: 'open',
    author: 'flowforge-bot',
    headRef: 'test/vault-aad',
  },
  {
    number: 202,
    repository: 'acme-org/flowforge-demo',
    title: 'Document UTC cron expression bounds',
    state: 'open',
    author: 'flowforge-bot',
    headRef: 'docs/cron-utc',
  },
];

const DEFAULT_CHECKS: readonly FixtureCheckRun[] = [
  { name: 'format-and-lint', status: 'completed', conclusion: 'success' },
  { name: 'unit-tests', status: 'completed', conclusion: 'success' },
  { name: 'integration-tests', status: 'completed', conclusion: 'success' },
];

export const SearchIssuesInputSchema = {
  repo: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/, 'Expected owner/repo format'),
  query: z.string().trim().max(200).optional(),
  state: z.enum(['open', 'closed', 'all']).default('open'),
  limit: z.number().int().min(1).max(20).default(10),
};

export const GetIssueInputSchema = {
  repo: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/, 'Expected owner/repo format'),
  issueNumber: z.number().int().positive().max(10_000_000),
};

export const ListPullRequestsInputSchema = {
  repo: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/, 'Expected owner/repo format'),
  state: z.enum(['open', 'closed', 'all']).default('open'),
  limit: z.number().int().min(1).max(20).default(10),
};

export const GetCheckStatusInputSchema = {
  repo: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/, 'Expected owner/repo format'),
  ref: z.string().trim().min(1).max(120).default('main'),
};

function boundedJsonTextResult(payload: Record<string, unknown>) {
  let serialized = JSON.stringify({
    dataSource: 'deterministic_fixture',
    ...payload,
  });
  if (Buffer.byteLength(serialized, 'utf8') > MCP_OPS_MAX_OUTPUT_BYTES) {
    serialized = JSON.stringify({
      truncated: true,
      fixtureMode: true,
      dataSource: 'deterministic_fixture',
      maxBytes: MCP_OPS_MAX_OUTPUT_BYTES,
      message: 'Tool output exceeded maximum allowed byte limit.',
    });
  }
  return {
    content: [{ type: 'text' as const, text: serialized }],
  };
}

export interface OpsMcpDataset {
  readonly issues?: readonly FixtureIssue[];
  readonly pullRequests?: readonly FixturePullRequest[];
  readonly checks?: readonly FixtureCheckRun[];
}

/**
 * Creates the official FlowForge read-only Engineering Ops MCP server.
 * Registers strictly 4 read-only fixture-backed tools:
 *   - search_issues
 *   - get_issue
 *   - list_pull_requests
 *   - get_check_status
 *
 * Exposes ZERO write, mutation, shell, HTTP proxy, or filesystem tools.
 */
export function createFlowForgeOpsMcpServer(dataset?: OpsMcpDataset): McpServer {
  const issues = dataset?.issues ?? DEFAULT_ISSUES;
  const pullRequests = dataset?.pullRequests ?? DEFAULT_PRS;
  const checks = dataset?.checks ?? DEFAULT_CHECKS;

  const server = new McpServer({
    name: 'flowforge-ops',
    version: '0.1.0',
  });

  server.registerTool(
    'search_issues',
    {
      title: 'Search Repository Issues (Read-Only Fixture)',
      description: 'Searches deterministic fixture repository issues by keyword and state.',
      inputSchema: SearchIssuesInputSchema,
    },
    async ({ repo, query, state, limit }) => {
      const normalizedQuery = (query ?? '').toLowerCase();
      const filtered = issues
        .filter((issue) => (state === 'all' ? true : issue.state === state))
        .filter((issue) => {
          if (!normalizedQuery) return true;
          const hay = `${issue.title} ${issue.body} ${issue.labels.join(' ')}`.toLowerCase();
          return normalizedQuery
            .split(/\s+/)
            .filter((tok) => tok.length >= 3)
            .some((tok) => hay.includes(tok));
        })
        .slice(0, limit);

      return boundedJsonTextResult({
        fixtureMode: true,
        repository: repo,
        count: filtered.length,
        items: filtered.map((i) => ({
          number: i.number,
          title: i.title,
          state: i.state,
          labels: i.labels,
        })),
      });
    },
  );

  server.registerTool(
    'get_issue',
    {
      title: 'Get Repository Issue Details (Read-Only Fixture)',
      description: 'Fetches a single issue from the deterministic fixture dataset.',
      inputSchema: GetIssueInputSchema,
    },
    async ({ repo, issueNumber }) => {
      const found = issues.find((i) => i.number === issueNumber);
      if (!found) {
        return boundedJsonTextResult({
          fixtureMode: true,
          repository: repo,
          found: false,
          issueNumber,
        });
      }
      return boundedJsonTextResult({
        fixtureMode: true,
        repository: repo,
        found: true,
        issue: {
          number: found.number,
          title: found.title,
          body: found.body,
          state: found.state,
          labels: found.labels,
        },
      });
    },
  );

  server.registerTool(
    'list_pull_requests',
    {
      title: 'List Repository Pull Requests (Read-Only Fixture)',
      description: 'Lists open/closed pull requests from the deterministic fixture dataset.',
      inputSchema: ListPullRequestsInputSchema,
    },
    async ({ repo, state, limit }) => {
      const filtered = pullRequests
        .filter((pr) => (state === 'all' ? true : pr.state === state))
        .slice(0, limit);

      return boundedJsonTextResult({
        fixtureMode: true,
        repository: repo,
        count: filtered.length,
        items: filtered,
      });
    },
  );

  server.registerTool(
    'get_check_status',
    {
      title: 'Get CI Check Status (Read-Only Fixture)',
      description: 'Returns CI check status summary for a git ref from the fixture dataset.',
      inputSchema: GetCheckStatusInputSchema,
    },
    async ({ repo, ref }) => {
      const failing = checks.filter((c) => c.conclusion === 'failure').length;
      return boundedJsonTextResult({
        fixtureMode: true,
        repository: repo,
        ref,
        totalCount: checks.length,
        conclusion: failing > 0 ? 'failure' : 'success',
        checks,
      });
    },
  );

  return server;
}
