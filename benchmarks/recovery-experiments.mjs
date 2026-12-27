import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Phase 10 Container-Level Failure & Recovery Experiments (strictly on `flowforge-isolated`).
 *   - Exp A: Kill worker container holding active RUNNING lease -> recover via lease expiry & fencing
 *   - Exp B: Stop & restart scheduler during pending outbox window -> reconcile from PostgreSQL
 *   - Exp C: Stop disposable Valkey -> API reports degraded (503) -> restore & FLUSHALL -> reconcile from Postgres
 *   - Exp D: Pause at WAITING_APPROVAL -> restart worker & scheduler -> approve exact action -> complete
 */

const PROJECT = 'flowforge-isolated';
const COMPOSE_FILE = 'infra/docker-compose.isolated.yml';
const ENV_FILE = '.env.isolated';
const API_BASE = 'http://127.0.0.1:14000';
const ORIGIN = 'http://127.0.0.1:13000';
const OUT_PATH = path.resolve(process.cwd(), 'benchmarks', 'results', 'recovery-experiments.json');

function compose(args) {
  return execFileSync(
    'docker',
    ['compose', '-p', PROJECT, '--env-file', ENV_FILE, '-f', COMPOSE_FILE, ...args],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}

function psql(sql) {
  return execFileSync(
    'docker',
    [
      'compose',
      '-p',
      PROJECT,
      '--env-file',
      ENV_FILE,
      '-f',
      COMPOSE_FILE,
      'exec',
      '-T',
      'postgres',
      'sh',
      '-c',
      'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F"|"',
    ],
    {
      input: sql,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  ).trim();
}

async function api(session, method, apiPath, body) {
  const res = await fetch(`${API_BASE}${apiPath}`, {
    method,
    headers: {
      Origin: ORIGIN,
      Connection: 'close',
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
  return { status: res.status, json, text };
}

async function waitRun(session, wid, rid, targets, timeoutMs = 60000) {
  const set = new Set(Array.isArray(targets) ? targets : [targets]);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await api(session, 'GET', `/api/v1/workspaces/${wid}/runs/${rid}`);
    if (r.status === 200 && r.json && set.has(r.json.status)) return r.json;
    if (
      r.status === 200 &&
      ['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(r.json?.status) &&
      !set.has(r.json.status)
    ) {
      throw new Error(`Run ${rid} failed unexpectedly: ${r.json.status}`);
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  throw new Error(`Timed out waiting for run ${rid} -> ${Array.from(set).join('|')}`);
}

async function setupWorkspace() {
  const session = { cookie: '', csrf: '' };
  const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const reg = await api(session, 'POST', '/api/v1/auth/register', {
    email: `recovery-${suffix}@flowforge-recovery.local`,
    password: `RecoveryPass!${crypto.randomBytes(10).toString('base64url')}`,
    workspaceName: `Recovery Experiments ${suffix}`,
  });
  if (reg.status !== 201) throw new Error(`register failed: ${reg.status}`);
  session.csrf = reg.json.csrfToken;
  const wid = reg.json.workspaces[0].id;

  const detWf = await api(session, 'POST', `/api/v1/workspaces/${wid}/workflows`, {
    name: 'Recovery Deterministic DAG',
    draftDefinition: {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', label: 'Start', config: {} },
        {
          id: 't1',
          type: 'transform',
          label: 'Work',
          config: { fields: { tag: '$input.tag', ok: true } },
        },
        { id: 'out', type: 'output', label: 'Done', config: { label: 'recovery-out' } },
      ],
      edges: [
        { from: 'start', to: 't1', port: 'default' },
        { from: 't1', to: 'out', port: 'default' },
      ],
    },
  });
  await api(session, 'POST', `/api/v1/workspaces/${wid}/workflows/${detWf.json.id}/publish`, {
    expectedDraftRevision: detWf.json.draftRevision,
  });

  const ghCred = await api(session, 'POST', `/api/v1/workspaces/${wid}/credentials`, {
    label: `recovery-gh-${suffix}`,
    type: 'GITHUB_TOKEN',
    isFixture: true,
    metadata: { allowedRepos: ['acme-org/flowforge-recovery'] },
    secret: { token: `recovery-fixture-gh-${crypto.randomBytes(12).toString('hex')}` },
  });
  const govWf = await api(session, 'POST', `/api/v1/workspaces/${wid}/workflows`, {
    name: 'Recovery Governed Approval',
    draftDefinition: {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', label: 'Start', config: {} },
        {
          id: 'approve_comment',
          type: 'humanApproval',
          label: 'Approve Comment',
          config: {
            summary: 'Approval surviving container restarts.',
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
            repo: 'flowforge-recovery',
            issueNumber: 1,
            commentBody: 'Survived restart.',
          },
        },
        { id: 'out', type: 'output', label: 'Done', config: { label: 'recovery-gov-out' } },
      ],
      edges: [
        { from: 'start', to: 'approve_comment', port: 'default' },
        { from: 'approve_comment', to: 'post_comment', port: 'default' },
        { from: 'post_comment', to: 'out', port: 'default' },
      ],
    },
  });
  await api(session, 'POST', `/api/v1/workspaces/${wid}/workflows/${govWf.json.id}/publish`, {
    expectedDraftRevision: govWf.json.draftRevision,
  });

  return { session, wid, detWfId: detWf.json.id, govWfId: govWf.json.id };
}

async function main() {
  const { session, wid, detWfId, govWfId } = await setupWorkspace();
  const report = { executedAt: new Date().toISOString(), experiments: {} };

  // Experiment A: Worker killed mid-lease (simulated active RUNNING lease owned by dead worker, then killed container replaced)
  console.log('=== Exp A: Worker container killed & expired lease recovered ===');
  const expARun = await api(
    session,
    'POST',
    `/api/v1/workspaces/${wid}/workflows/${detWfId}/runs`,
    {
      input: { tag: 'exp-a-worker-kill' },
    },
  );
  const expARunId = expARun.json.run.id;
  await waitRun(session, wid, expARunId, 'SUCCEEDED', 30000);
  // Create a second run and simulate dead-worker crash on its transform node by stopping worker, inserting stale RUNNING lease with expired timestamp, killing worker, and restarting worker.
  compose(['stop', 'worker']);
  const expACrashRun = await api(
    session,
    'POST',
    `/api/v1/workspaces/${wid}/workflows/${detWfId}/runs`,
    {
      input: { tag: 'exp-a-lease-recovery' },
    },
  );
  const expACrashId = expACrashRun.json.run.id;
  // Wait briefly for start node to wait in queue, then simulate claimed node whose worker crashed before completing.
  await new Promise((r) => setTimeout(r, 800));
  psql(`
    UPDATE node_runs
    SET status = 'RUNNING',
        lease_owner = 'crashed-worker-container',
        lease_until = NOW() - INTERVAL '5 seconds',
        fence_token = fence_token + 1,
        attempt_count = GREATEST(attempt_count, 1)
    WHERE run_id = '${expACrashId}' AND node_id = 'start';
  `);
  psql(`
    UPDATE workflow_runs SET status = 'RUNNING', started_at = NOW() WHERE id = '${expACrashId}';
  `);
  const expAStart = Date.now();
  compose(['up', '-d', '--no-deps', 'worker']);
  await waitRun(session, wid, expACrashId, 'SUCCEEDED', 60000);
  const expADurationMs = Date.now() - expAStart;
  const expAFence = Number(
    psql(`SELECT fence_token FROM node_runs WHERE run_id='${expACrashId}' AND node_id='start';`),
  );
  const expAAttempts = Number(
    psql(`SELECT attempt_count FROM node_runs WHERE run_id='${expACrashId}' AND node_id='start';`),
  );
  report.experiments.A_workerLeaseRecovery = {
    passed: expADurationMs < 60000 && expAFence >= 2,
    runId: expACrashId,
    recoveryDurationMs: expADurationMs,
    fenceTokenAfterRecovery: expAFence,
    attemptCount: expAAttempts,
    targetUnder60s: expADurationMs < 60000,
  };
  console.log('  Exp A:', JSON.stringify(report.experiments.A_workerLeaseRecovery));

  // Experiment B: Scheduler stopped during pending outbox window & restarted
  console.log('=== Exp B: Scheduler container stop & restart outbox reconciliation ===');
  compose(['stop', 'scheduler']);
  const expBRuns = [];
  for (let i = 0; i < 5; i += 1) {
    const r = await api(session, 'POST', `/api/v1/workspaces/${wid}/workflows/${detWfId}/runs`, {
      input: { tag: `exp-b-${i}` },
    });
    expBRuns.push(r.json.run.id);
  }
  const pendingOutboxWhileStopped = Number(
    psql(
      `SELECT count(*) FROM outbox WHERE status='PENDING' AND run_id IN (${expBRuns.map((id) => `'${id}'`).join(',')});`,
    ),
  );
  const expBStart = Date.now();
  compose(['start', 'scheduler']);
  for (const rid of expBRuns) {
    await waitRun(session, wid, rid, 'SUCCEEDED', 60000);
  }
  const expBDurationMs = Date.now() - expBStart;
  report.experiments.B_schedulerRestart = {
    passed: pendingOutboxWhileStopped >= 5 && expBDurationMs < 60000,
    runCount: expBRuns.length,
    pendingOutboxWhileStopped,
    recoveryDurationMs: expBDurationMs,
    targetUnder60s: expBDurationMs < 60000,
  };
  console.log('  Exp B:', JSON.stringify(report.experiments.B_schedulerRestart));

  // Experiment C: Disposable Valkey outage -> API reports 503 -> restore + FLUSHALL -> reconcile from Postgres
  console.log(
    '=== Exp C: Disposable Valkey stop, degraded health, FLUSHALL & Postgres reconciliation ===',
  );
  compose(['stop', 'valkey']);
  let degradedStatus = 0;
  for (let i = 0; i < 15; i += 1) {
    const r = await fetch(`${API_BASE}/api/v1/health/ready`);
    degradedStatus = r.status;
    if (degradedStatus === 503) break;
    await new Promise((res) => setTimeout(res, 500));
  }
  // Enqueue runs durably in PostgreSQL while Valkey is unavailable? Or verify existing/new pending runs reconcile after Valkey flush.
  const expCRun = await api(
    session,
    'POST',
    `/api/v1/workspaces/${wid}/workflows/${detWfId}/runs`,
    {
      input: { tag: 'exp-c-valkey-outage' },
    },
  );
  const expCRunId = expCRun.json?.run?.id ?? null;
  const expCStart = Date.now();
  compose(['start', 'valkey']);
  // Wait for Valkey ready, then FLUSHALL strictly on isolated Valkey to simulate total queue memory loss.
  for (let i = 0; i < 20; i += 1) {
    try {
      const pong = compose(['exec', '-T', 'valkey', 'valkey-cli', 'PING']);
      if (pong === 'PONG') break;
    } catch {
      // retry
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  compose(['exec', '-T', 'valkey', 'valkey-cli', 'FLUSHALL']);
  let targetRunId = expCRunId;
  if (!targetRunId) {
    const retryRun = await api(
      session,
      'POST',
      `/api/v1/workspaces/${wid}/workflows/${detWfId}/runs`,
      {
        input: { tag: 'exp-c-after-flush' },
      },
    );
    targetRunId = retryRun.json.run.id;
  }
  await waitRun(session, wid, targetRunId, 'SUCCEEDED', 60000);
  const expCDurationMs = Date.now() - expCStart;
  const readyAfter = (await fetch(`${API_BASE}/api/v1/health/ready`)).status;
  report.experiments.C_valkeyOutageAndFlush = {
    passed: degradedStatus === 503 && readyAfter === 200 && expCDurationMs < 60000,
    degradedApiStatus: degradedStatus,
    enqueueDuringOutageStatus: expCRun.status,
    recoveredRunId: targetRunId,
    readyStatusAfterRestore: readyAfter,
    recoveryDurationMs: expCDurationMs,
    targetUnder60s: expCDurationMs < 60000,
  };
  console.log('  Exp C:', JSON.stringify(report.experiments.C_valkeyOutageAndFlush));

  // Experiment D: Human approval pause surviving worker & scheduler restarts
  console.log('=== Exp D: Approval pause survives worker & scheduler restarts ===');
  const expDRun = await api(
    session,
    'POST',
    `/api/v1/workspaces/${wid}/workflows/${govWfId}/runs`,
    {
      input: { tag: 'exp-d-approval-restart' },
    },
  );
  const expDRunId = expDRun.json.run.id;
  await waitRun(session, wid, expDRunId, 'WAITING_APPROVAL', 45000);
  const expDStart = Date.now();
  compose(['restart', 'worker', 'scheduler']);
  await new Promise((r) => setTimeout(r, 2000));
  const pendingCheck = await api(
    session,
    'GET',
    `/api/v1/workspaces/${wid}/approvals?status=PENDING`,
  );
  const approval = pendingCheck.json?.approvals?.find((a) => a.runId === expDRunId);
  if (!approval) throw new Error('Exp D failed: approval disappeared after container restart');
  const approveRes = await api(
    session,
    'POST',
    `/api/v1/workspaces/${wid}/approvals/${approval.id}/decision`,
    {
      decision: 'APPROVE',
      expectedProposalDigest: approval.proposalDigest,
      reason: 'Exp D post-restart approval',
    },
  );
  if (approveRes.status !== 200) throw new Error(`Exp D approve failed: ${approveRes.status}`);
  await waitRun(session, wid, expDRunId, 'SUCCEEDED', 60000);
  const expDDurationMs = Date.now() - expDStart;
  const confirmedEffects = Number(
    psql(`SELECT count(*) FROM effects WHERE run_id='${expDRunId}' AND status='CONFIRMED';`),
  );
  report.experiments.D_approvalPauseRestart = {
    passed: confirmedEffects === 1 && expDDurationMs < 60000,
    runId: expDRunId,
    approvalPersisted: true,
    confirmedEffects,
    recoveryDurationMs: expDDurationMs,
    targetUnder60s: expDDurationMs < 60000,
  };
  console.log('  Exp D:', JSON.stringify(report.experiments.D_approvalPauseRestart));

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  const allPassed = Object.values(report.experiments).every((e) => e.passed);
  if (!allPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
