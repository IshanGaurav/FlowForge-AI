import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Isolated deployment smoke test executed against the containerized stack via the
 * Next.js same-origin runtime proxy (default http://127.0.0.1:13000).
 *
 * Usage:
 *   node benchmarks/smoke-deployment.mjs
 *   node benchmarks/smoke-deployment.mjs --verify-persisted <state-file>
 */

const WEB_BASE = (process.env.SMOKE_WEB_URL ?? 'http://127.0.0.1:13000').replace(/\/+$/, '');
const ORIGIN = new URL(WEB_BASE).origin;
const STATE_PATH = path.resolve(process.cwd(), 'benchmarks', 'results', 'smoke-state.json');

function assertLoopbackTarget(urlStr) {
  const parsed = new URL(urlStr);
  const allowed = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (!allowed.has(parsed.hostname)) {
    throw new Error(`Refusing to run smoke test against non-loopback host: ${parsed.hostname}`);
  }
}

assertLoopbackTarget(WEB_BASE);

function signGitHub(rawBody, secret) {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

async function apiRequest(session, method, apiPath, body, extraHeaders = {}) {
  const headers = {
    Origin: ORIGIN,
    ...(session.cookie ? { Cookie: session.cookie } : {}),
    ...(session.csrf && method !== 'GET' && method !== 'HEAD'
      ? { 'X-CSRF-Token': session.csrf }
      : {}),
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...extraHeaders,
  };
  const res = await fetch(`${WEB_BASE}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    redirect: 'manual',
  });
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const sc of setCookies) {
    const kv = sc.split(';')[0];
    if (kv && kv.startsWith('ff_session=')) {
      session.cookie = kv;
    }
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function waitForRunStatus(session, workspaceId, runId, targetStatuses, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  const targets = new Set(Array.isArray(targetStatuses) ? targetStatuses : [targetStatuses]);
  while (Date.now() < deadline) {
    const res = await apiRequest(session, 'GET', `/api/v1/workspaces/${workspaceId}/runs/${runId}`);
    if (res.status === 200 && res.json) {
      if (targets.has(res.json.status)) return res.json;
      if (
        ['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(res.json.status) &&
        !targets.has(res.json.status)
      ) {
        throw new Error(
          `Run ${runId} entered unexpected terminal status ${res.json.status}: ${JSON.stringify(res.json.error ?? res.json.stopReason)}`,
        );
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for run ${runId} to reach ${Array.from(targets).join('|')}`);
}

async function verifySseStream(session, workspaceId, runId) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20000);
  let sawEvent = false;
  let bytes = 0;
  try {
    const res = await fetch(
      `${WEB_BASE}/api/v1/workspaces/${workspaceId}/runs/${runId}/events/stream?afterSeq=0`,
      {
        headers: {
          Accept: 'text/event-stream',
          Cookie: session.cookie,
        },
        signal: ac.signal,
      },
    );
    if (res.status !== 200) {
      throw new Error(`SSE stream returned HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const streamDeadline = Date.now() + 19000;
    let buf = '';
    while (Date.now() < streamDeadline) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes('event: execution_event') || buf.includes('id:')) {
        sawEvent = true;
        break;
      }
    }
    await reader.cancel().catch(() => {});
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  if (!sawEvent) {
    throw new Error(`SSE stream did not emit execution events (received ${bytes} bytes)`);
  }
  return { sawEvent, bytes };
}

async function runVerifyPersisted() {
  const saved = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  const session = { cookie: '', csrf: '' };
  const login = await apiRequest(session, 'POST', '/api/v1/auth/login', {
    email: saved.email,
    password: saved.password,
  });
  if (login.status !== 200) {
    throw new Error(`Post-restart login failed with HTTP ${login.status}`);
  }
  session.csrf = login.json.csrfToken;
  for (const [label, runId] of Object.entries(saved.runs)) {
    const r = await apiRequest(
      session,
      'GET',
      `/api/v1/workspaces/${saved.workspaceId}/runs/${runId}`,
    );
    if (r.status !== 200 || r.json?.status !== 'SUCCEEDED') {
      throw new Error(
        `Post-restart run check failed for ${label} (${runId}): HTTP ${r.status} status=${r.json?.status}`,
      );
    }
  }
  console.log(
    JSON.stringify({
      ok: true,
      mode: 'verify-persisted',
      verifiedRuns: Object.keys(saved.runs).length,
    }),
  );
}

async function runFullSmoke() {
  const session = { cookie: '', csrf: '' };

  // 1. Health & proxy security checks
  const live = await fetch(`${WEB_BASE}/api/v1/health/live`);
  const ready = await fetch(`${WEB_BASE}/api/v1/health/ready`);
  const metrics = await fetch(`${WEB_BASE}/api/v1/metrics`);
  if (!live.ok) throw new Error(`health/live failed: ${live.status}`);
  if (!ready.ok) throw new Error(`health/ready failed: ${ready.status}`);
  if (metrics.status !== 403)
    throw new Error(`web proxy /api/v1/metrics must return 403, got ${metrics.status}`);

  // 2. Register isolated smoke user & workspace
  const email = `smoke-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@flowforge-smoke.local`;
  const password = `SmokeTest!${crypto.randomBytes(9).toString('base64url')}`;
  const reg = await apiRequest(session, 'POST', '/api/v1/auth/register', {
    email,
    password,
    workspaceName: 'Phase 10 Deployment Smoke',
  });
  if (reg.status !== 201) {
    throw new Error(`register failed: HTTP ${reg.status} ${reg.text}`);
  }
  session.csrf = reg.json.csrfToken;
  const workspaceId = reg.json.workspaces[0].id;

  // 3. Deterministic DAG workflow: create -> validate -> publish -> run -> SSE -> SUCCEEDED
  const detGraph = {
    schemaVersion: 1,
    nodes: [
      { id: 'start', type: 'manualTrigger', label: 'Start', config: {} },
      {
        id: 't1',
        type: 'transform',
        label: 'Transform Input',
        config: { fields: { env: '$input.env', ok: true } },
      },
      { id: 'out', type: 'output', label: 'Result', config: { label: 'smoke-result' } },
    ],
    edges: [
      { from: 'start', to: 't1', port: 'default' },
      { from: 't1', to: 'out', port: 'default' },
    ],
  };

  const detWf = await apiRequest(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows`, {
    name: 'Smoke Deterministic DAG',
    draftDefinition: detGraph,
  });
  if (detWf.status !== 201)
    throw new Error(`create deterministic workflow failed: ${detWf.status} ${detWf.text}`);

  const detPub = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/workflows/${detWf.json.id}/publish`,
    { expectedDraftRevision: detWf.json.draftRevision },
  );
  if (detPub.status !== 200 && detPub.status !== 201) {
    throw new Error(`publish deterministic workflow failed: ${detPub.status} ${detPub.text}`);
  }

  const detRun = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/workflows/${detWf.json.id}/runs`,
    { input: { env: 'isolated-docker' } },
  );
  if (detRun.status !== 202)
    throw new Error(`run deterministic workflow failed: ${detRun.status} ${detRun.text}`);
  const detFinal = await waitForRunStatus(session, workspaceId, detRun.json.run.id, 'SUCCEEDED');
  const sseResult = await verifySseStream(session, workspaceId, detRun.json.run.id);

  // 4. Mock AI + bundled MCP stdio server inside worker container
  const aiGraph = {
    schemaVersion: 1,
    nodes: [
      { id: 'start', type: 'manualTrigger', label: 'Start AI', config: {} },
      {
        id: 'triage_agent',
        type: 'aiAgent',
        label: 'AI Triage Agent',
        config: {
          provider: 'mock',
          model: 'flowforge-mock-triage-v1',
          instructions: 'Classify the issue using read-only MCP tools.',
          maxSteps: 4,
          maxToolCalls: 2,
          maxTokens: 4000,
          outputSchema: 'issue_triage',
          mcpServer: 'flowforge-ops',
          allowedTools: ['search_issues', 'get_issue'],
        },
      },
      { id: 'out', type: 'output', label: 'AI Out', config: { label: 'smoke-ai' } },
    ],
    edges: [
      { from: 'start', to: 'triage_agent', port: 'default' },
      { from: 'triage_agent', to: 'out', port: 'default' },
    ],
  };

  const aiWf = await apiRequest(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows`, {
    name: 'Smoke AI MCP Workflow',
    draftDefinition: aiGraph,
  });
  if (aiWf.status !== 201)
    throw new Error(`create AI workflow failed: ${aiWf.status} ${aiWf.text}`);
  const aiPub = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/workflows/${aiWf.json.id}/publish`,
    { expectedDraftRevision: aiWf.json.draftRevision },
  );
  if (aiPub.status !== 200 && aiPub.status !== 201) {
    throw new Error(`publish AI workflow failed: ${aiPub.status} ${aiPub.text}`);
  }
  const aiRun = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/workflows/${aiWf.json.id}/runs`,
    {
      input: {
        repository: 'acme-org/flowforge-demo',
        issueNumber: 101,
        title: 'Database timeout under load',
        body: 'Seeing intermittent timeouts in checkout service',
      },
    },
  );
  if (aiRun.status !== 202)
    throw new Error(`run AI workflow failed: ${aiRun.status} ${aiRun.text}`);
  const aiFinal = await waitForRunStatus(
    session,
    workspaceId,
    aiRun.json.run.id,
    'SUCCEEDED',
    60000,
  );

  // 5. Governed human-approval + fixture GitHub effect workflow
  const webhookSecret = `flowforge-smoke-wh-${crypto.randomBytes(12).toString('hex')}`;
  const whCred = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/credentials`,
    {
      label: 'smoke-wh-secret',
      type: 'GITHUB_WEBHOOK_SECRET',
      isFixture: true,
      metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
      secret: { secret: webhookSecret },
    },
  );
  const ghCred = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/credentials`,
    {
      label: 'smoke-gh-token',
      type: 'GITHUB_TOKEN',
      isFixture: true,
      metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
      secret: { token: `flowforge-smoke-fixture-token-${crypto.randomBytes(8).toString('hex')}` },
    },
  );
  if (whCred.status !== 201 || ghCred.status !== 201) {
    throw new Error(`credential creation failed: wh=${whCred.status} gh=${ghCred.status}`);
  }

  const govGraph = {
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
          credentialRef: whCred.json.id,
        },
      },
      {
        id: 'approve_comment',
        type: 'humanApproval',
        label: 'Approve Comment',
        config: {
          summary: 'Review proposed fixture comment before execution.',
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
          credentialRef: ghCred.json.id,
          operation: 'addComment',
          owner: 'acme-org',
          repo: 'flowforge-demo',
          issueNumber: 1,
          commentBody: 'Smoke test approved comment.',
        },
      },
      { id: 'out', type: 'output', label: 'Gov Out', config: { label: 'smoke-gov' } },
    ],
    edges: [
      { from: 'gh_webhook', to: 'approve_comment', port: 'default' },
      { from: 'approve_comment', to: 'post_comment', port: 'default' },
      { from: 'post_comment', to: 'out', port: 'default' },
    ],
  };

  const govWf = await apiRequest(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows`, {
    name: 'Smoke Governed Approval',
    draftDefinition: govGraph,
  });
  if (govWf.status !== 201)
    throw new Error(`create gov workflow failed: ${govWf.status} ${govWf.text}`);
  const govPub = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/workflows/${govWf.json.id}/publish`,
    { expectedDraftRevision: govWf.json.draftRevision },
  );
  if (govPub.status !== 200 && govPub.status !== 201) {
    throw new Error(`publish gov workflow failed: ${govPub.status} ${govPub.text}`);
  }
  const trigger = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/workflows/${govWf.json.id}/triggers`,
    {
      type: 'WEBHOOK',
      name: 'Smoke GitHub Webhook',
      workflowVersionId: govPub.json.version.id,
      enabled: true,
      credentialId: whCred.json.id,
      config: {
        source: 'github',
        events: ['issues'],
        actions: ['opened'],
        repository: 'acme-org/flowforge-demo',
      },
    },
  );
  if (trigger.status !== 201)
    throw new Error(`create trigger failed: ${trigger.status} ${trigger.text}`);

  const rawWebhook = JSON.stringify({
    action: 'opened',
    repository: { full_name: 'acme-org/flowforge-demo' },
    issue: { number: 1, title: 'Smoke issue' },
  });
  const webhookPath = trigger.json.webhookEndpointPath;
  const deliveryRes = await fetch(`${WEB_BASE}${webhookPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': 'issues',
      'X-GitHub-Delivery': `smoke-${crypto.randomUUID()}`,
      'X-Hub-Signature-256': signGitHub(rawWebhook, webhookSecret),
    },
    body: rawWebhook,
  });
  const deliveryText = await deliveryRes.text();
  if (deliveryRes.status !== 202 && deliveryRes.status !== 200) {
    throw new Error(`signed webhook failed: HTTP ${deliveryRes.status} ${deliveryText}`);
  }
  const deliveryJson = JSON.parse(deliveryText);
  const govRunId = deliveryJson.runs?.[0]?.runId ?? deliveryJson.runIds?.[0];
  if (!govRunId) throw new Error(`webhook response missing runId: ${deliveryText}`);

  await waitForRunStatus(session, workspaceId, govRunId, 'WAITING_APPROVAL', 45000);

  const approvals = await apiRequest(
    session,
    'GET',
    `/api/v1/workspaces/${workspaceId}/approvals?status=PENDING`,
  );
  const targetApproval = approvals.json?.approvals?.find((a) => a.runId === govRunId);
  if (!targetApproval) throw new Error(`pending approval not found for run ${govRunId}`);

  const approveRes = await apiRequest(
    session,
    'POST',
    `/api/v1/workspaces/${workspaceId}/approvals/${targetApproval.id}/decision`,
    {
      decision: 'APPROVE',
      expectedProposalDigest: targetApproval.proposalDigest,
      reason: 'Phase 10 container smoke verification',
    },
  );
  if (approveRes.status !== 200) {
    throw new Error(`approval decision failed: ${approveRes.status} ${approveRes.text}`);
  }
  const govFinal = await waitForRunStatus(session, workspaceId, govRunId, 'SUCCEEDED', 45000);

  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify({
      email,
      password,
      workspaceId,
      runs: {
        deterministic: detFinal.id,
        agenticMcp: aiFinal.id,
        governedApproval: govFinal.id,
      },
    }),
    { mode: 0o600 },
  );

  console.log(
    JSON.stringify({
      ok: true,
      mode: 'full-smoke',
      webBase: WEB_BASE,
      healthLive: live.status,
      healthReady: ready.status,
      metricsProxyBlockedStatus: metrics.status,
      sse: sseResult,
      deterministicStatus: detFinal.status,
      agenticMcpStatus: aiFinal.status,
      governedApprovalStatus: govFinal.status,
      webhookStatus: deliveryRes.status,
      approvalCount: approvals.json?.approvals?.length ?? 0,
    }),
  );
}

const mode = process.argv[2];
if (mode === '--verify-persisted') {
  runVerifyPersisted().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
} else {
  runFullSmoke().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
