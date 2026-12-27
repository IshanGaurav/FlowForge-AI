import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Prepares isolated benchmark fixtures against the isolated containerized API
 * (never touches developer DB or existing accounts). Writes context to
 * gitignored benchmarks/results/fixture-context.json without printing secrets.
 */
const API_BASE = (process.env.BENCH_API_URL ?? 'http://127.0.0.1:14000').replace(/\/+$/, '');
const ORIGIN = 'http://127.0.0.1:13000';
const OUT_FILE = path.resolve(process.cwd(), 'benchmarks', 'results', 'fixture-context.json');

const parsed = new URL(API_BASE);
if (!new Set(['127.0.0.1', 'localhost']).has(parsed.hostname)) {
  throw new Error(`Refusing benchmark setup against non-loopback host: ${parsed.hostname}`);
}

async function req(session, method, apiPath, body) {
  const res = await fetch(`${API_BASE}${apiPath}`, {
    method,
    headers: {
      Origin: ORIGIN,
      ...(session.cookie ? { Cookie: session.cookie } : {}),
      ...(session.csrf && method !== 'GET' ? { 'X-CSRF-Token': session.csrf } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const sc of setCookies) {
    const kv = sc.split(';')[0];
    if (kv && kv.startsWith('ff_session=')) session.cookie = kv;
  }
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new Error(`${method} ${apiPath} failed HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return json;
}

async function main() {
  const session = { cookie: '', csrf: '' };
  const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const email = `bench-${suffix}@flowforge-bench.local`;
  const password = `BenchPass!${crypto.randomBytes(12).toString('base64url')}`;

  const reg = await req(session, 'POST', '/api/v1/auth/register', {
    email,
    password,
    workspaceName: `Benchmark Workspace ${suffix}`,
  });
  session.csrf = reg.csrfToken;
  const workspaceId = reg.workspaces[0].id;

  // 1. Lightweight deterministic DAG (trigger -> transform -> output)
  const lightWf = await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows`, {
    name: 'Bench Lightweight DAG',
    draftDefinition: {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', label: 'Start', config: {} },
        {
          id: 't1',
          type: 'transform',
          label: 'Normalize',
          config: { fields: { tag: '$input.tag', ok: true } },
        },
        { id: 'out', type: 'output', label: 'Done', config: { label: 'bench-light' } },
      ],
      edges: [
        { from: 'start', to: 't1', port: 'default' },
        { from: 't1', to: 'out', port: 'default' },
      ],
    },
  });
  await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows/${lightWf.id}/publish`, {
    expectedDraftRevision: lightWf.draftRevision,
  });

  // 2. Signed webhook trigger workflow
  const webhookSecret = `bench-wh-${crypto.randomBytes(16).toString('hex')}`;
  const whCred = await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/credentials`, {
    label: `bench-wh-${suffix}`,
    type: 'GITHUB_WEBHOOK_SECRET',
    isFixture: true,
    metadata: { allowedRepos: ['acme-org/flowforge-bench'] },
    secret: { secret: webhookSecret },
  });
  const whWf = await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows`, {
    name: 'Bench Signed Webhook DAG',
    draftDefinition: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'gh_webhook',
          type: 'webhookTrigger',
          label: 'GitHub Webhook',
          config: {
            source: 'github',
            event: 'issues',
            actions: ['opened'],
            credentialRef: whCred.id,
          },
        },
        {
          id: 't1',
          type: 'transform',
          label: 'Extract',
          config: { fields: { title: '$input.issue.title' } },
        },
        { id: 'out', type: 'output', label: 'Out', config: { label: 'bench-wh' } },
      ],
      edges: [
        { from: 'gh_webhook', to: 't1', port: 'default' },
        { from: 't1', to: 'out', port: 'default' },
      ],
    },
  });
  const whPub = await req(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/workflows/${whWf.id}/publish`,
    {
      expectedDraftRevision: whWf.draftRevision,
    },
  );
  const trigger = await req(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/workflows/${whWf.id}/triggers`,
    {
      type: 'WEBHOOK',
      name: 'Bench GitHub Webhook',
      workflowVersionId: whPub.version.id,
      enabled: true,
      credentialId: whCred.id,
      config: {
        source: 'github',
        events: ['issues'],
        actions: ['opened'],
        repository: 'acme-org/flowforge-bench',
      },
    },
  );
  const webhookConnectionId = String(trigger.webhookEndpointPath ?? '')
    .split('/')
    .pop();

  // 3. Representative agentic workflow (mock AI + read-only MCP stdio)
  const aiWf = await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows`, {
    name: 'Bench Mock AI MCP Triage',
    draftDefinition: {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', label: 'Start', config: {} },
        {
          id: 'triage_agent',
          type: 'aiAgent',
          label: 'AI Triage Agent',
          config: {
            provider: 'mock',
            model: 'flowforge-mock-triage-v1',
            instructions: 'Classify issue using read-only MCP tools.',
            maxSteps: 4,
            maxToolCalls: 2,
            maxTokens: 4000,
            outputSchema: 'issue_triage',
            mcpServer: 'flowforge-ops',
            allowedTools: ['search_issues', 'get_issue'],
          },
        },
        { id: 'out', type: 'output', label: 'Out', config: { label: 'bench-ai' } },
      ],
      edges: [
        { from: 'start', to: 'triage_agent', port: 'default' },
        { from: 'triage_agent', to: 'out', port: 'default' },
      ],
    },
  });
  await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows/${aiWf.id}/publish`, {
    expectedDraftRevision: aiWf.draftRevision,
  });

  // 4. Governed approval + fixture GitHub effect workflow
  const ghCred = await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/credentials`, {
    label: `bench-gh-${suffix}`,
    type: 'GITHUB_TOKEN',
    isFixture: true,
    metadata: { allowedRepos: ['acme-org/flowforge-bench'] },
    secret: { token: `bench-fixture-gh-${crypto.randomBytes(12).toString('hex')}` },
  });
  const govWf = await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows`, {
    name: 'Bench Governed Approval DAG',
    draftDefinition: {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', label: 'Start', config: {} },
        {
          id: 'approve_comment',
          type: 'humanApproval',
          label: 'Approve Comment',
          config: {
            summary: 'Benchmark governed fixture action approval.',
            targetActionNodeId: 'post_comment',
            expiryMinutes: 60,
            rejectionBehavior: 'fail_run',
          },
        },
        {
          id: 'post_comment',
          type: 'githubAction',
          label: 'Post Fixture Comment',
          config: {
            credentialRef: ghCred.id,
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-bench',
            issueNumber: 1,
            commentBody: 'Benchmark approved fixture comment.',
          },
        },
        { id: 'out', type: 'output', label: 'Out', config: { label: 'bench-gov' } },
      ],
      edges: [
        { from: 'start', to: 'approve_comment', port: 'default' },
        { from: 'approve_comment', to: 'post_comment', port: 'default' },
        { from: 'post_comment', to: 'out', port: 'default' },
      ],
    },
  });
  await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows/${govWf.id}/publish`, {
    expectedDraftRevision: govWf.draftRevision,
  });

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const ctx = {
    createdAt: new Date().toISOString(),
    workspaceId,
    sessionCookie: session.cookie,
    csrfToken: session.csrf,
    origin: ORIGIN,
    lightWorkflowId: lightWf.id,
    webhookWorkflowId: whWf.id,
    webhookConnectionId,
    webhookSecret,
    aiWorkflowId: aiWf.id,
    governedWorkflowId: govWf.id,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(ctx, null, 2), { mode: 0o600 });
  console.log(
    JSON.stringify({ ok: true, workspaceId, outFile: 'benchmarks/results/fixture-context.json' }),
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
