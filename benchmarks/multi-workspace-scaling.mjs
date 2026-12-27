import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Multi-Workspace Horizontal Scaling Benchmark (Phase 10.1):
 *   - 4 isolated fixture workspaces (W = 4)
 *   - Per-workspace concurrency limit UNCHANGED (WORKER_MAX_CONCURRENCY_PER_WORKSPACE=2)
 *   - Per-worker concurrency UNCHANGED (WORKER_CONCURRENCY=4)
 *   - 40 lightweight DAG runs per trial, distributed fairly (10 runs per workspace)
 *   - 2 repeated trials for `--scale worker=1` and 2 repeated trials for `--scale worker=2`
 *   - Live PostgreSQL sampling during execution for peak simultaneous RUNNING workflows,
 *     peak simultaneous RUNNING node_runs, and peak PENDING outbox backlog.
 */

const PROJECT = 'flowforge-isolated';
const COMPOSE_FILE = 'infra/docker-compose.isolated.yml';
const ENV_FILE = '.env.isolated';
const API_BASE = (process.env.BENCH_API_URL ?? 'http://127.0.0.1:14000').replace(/\/+$/, '');
const ORIGIN = 'http://127.0.0.1:13000';
const RESULTS_PATH = path.resolve(
  process.cwd(),
  'benchmarks',
  'results',
  'multi-workspace-scaling.json',
);

const WORKSPACE_COUNT = 4;
const RUNS_PER_WORKSPACE = 10; // 40 total per trial

function compose(args) {
  return execFileSync(
    'docker',
    ['compose', '-p', PROJECT, '--env-file', ENV_FILE, '-f', COMPOSE_FILE, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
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
    { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();
}

function dockerStatsSnapshot() {
  try {
    const raw = execFileSync(
      'docker',
      ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}'],
      { encoding: 'utf8' },
    );
    return raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith(PROJECT))
      .map((line) => {
        const [name, cpu, mem] = line.split('|');
        return { name, cpu, mem };
      });
  } catch {
    return [];
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function req(session, method, apiPath, body, extraHeaders = {}) {
  const res = await fetch(`${API_BASE}${apiPath}`, {
    method,
    headers: {
      Origin: ORIGIN,
      Connection: 'close',
      ...(session.cookie ? { Cookie: session.cookie } : {}),
      ...(session.csrf && method !== 'GET' ? { 'X-CSRF-Token': session.csrf } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  for (const sc of res.headers.getSetCookie?.() ?? []) {
    const kv = sc.split(';')[0];
    if (kv?.startsWith('ff_session=')) session.cookie = kv;
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} ${apiPath} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return text ? JSON.parse(text) : null;
}

async function setupWorkspaces() {
  const workspaces = [];
  const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  for (let i = 0; i < WORKSPACE_COUNT; i += 1) {
    const session = { cookie: '', csrf: '' };
    const reg = await req(session, 'POST', '/api/v1/auth/register', {
      email: `mw-${suffix}-w${i}@flowforge-bench.local`,
      password: `MwBench!${crypto.randomBytes(12).toString('base64url')}`,
      workspaceName: `MW Bench WS ${i} ${suffix}`,
    });
    session.csrf = reg.csrfToken;
    const workspaceId = reg.workspaces[0].id;
    const wf = await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows`, {
      name: `MW Bench DAG ${i}`,
      draftDefinition: {
        schemaVersion: 1,
        nodes: [
          { id: 'start', type: 'manualTrigger', label: 'Start', config: {} },
          {
            id: 't1',
            type: 'transform',
            label: 'Step 1',
            config: { fields: { ws: '$input.ws', idx: '$input.idx', stage: 1 } },
          },
          {
            id: 't2',
            type: 'transform',
            label: 'Step 2',
            config: { fields: { prev: '$nodes.t1.ws', stage: 2 } },
          },
          {
            id: 't3',
            type: 'transform',
            label: 'Step 3',
            config: { fields: { prev: '$nodes.t2.stage', stage: 3 } },
          },
          { id: 'out', type: 'output', label: 'Done', config: { label: 'mw-bench' } },
        ],
        edges: [
          { from: 'start', to: 't1', port: 'default' },
          { from: 't1', to: 't2', port: 'default' },
          { from: 't2', to: 't3', port: 'default' },
          { from: 't3', to: 'out', port: 'default' },
        ],
      },
    });
    await req(session, 'POST', `/api/v1/workspaces/${workspaceId}/workflows/${wf.id}/publish`, {
      expectedDraftRevision: wf.draftRevision,
    });
    workspaces.push({ session, workspaceId, workflowId: wf.id });
  }
  return workspaces;
}

async function runTrial(workspaces, replicas, trialNum) {
  compose(['up', '-d', '--no-deps', '--scale', `worker=${replicas}`, 'worker']);
  await new Promise((r) => setTimeout(r, 3500));

  const batchTag = `mw-w${replicas}-t${trialNum}-${crypto.randomBytes(3).toString('hex')}`;
  const wsIdsSql = workspaces.map((w) => `'${w.workspaceId}'`).join(',');
  const totalExpected = WORKSPACE_COUNT * RUNS_PER_WORKSPACE;

  // Build interleaved round-robin submission list for fair multi-workspace distribution
  const tasks = [];
  for (let idx = 0; idx < RUNS_PER_WORKSPACE; idx += 1) {
    for (let w = 0; w < WORKSPACE_COUNT; w += 1) {
      tasks.push({ ws: workspaces[w], w, idx });
    }
  }

  let peakRunningWorkflows = 0;
  let peakRunningNodes = 0;
  let peakPendingOutbox = 0;
  let peakInFlightRuns = 0;
  let polling = true;

  const sampleLoop = (async () => {
    while (polling) {
      try {
        const line = psql(`
          SELECT
            (SELECT count(*) FROM workflow_runs WHERE workspace_id IN (${wsIdsSql}) AND input->>'batchTag'='${batchTag}' AND status='RUNNING'),
            (SELECT count(*) FROM workflow_runs WHERE workspace_id IN (${wsIdsSql}) AND input->>'batchTag'='${batchTag}' AND status IN ('QUEUED','RUNNING')),
            (SELECT count(*) FROM node_runs nr JOIN workflow_runs wr ON wr.id=nr.run_id WHERE wr.workspace_id IN (${wsIdsSql}) AND wr.input->>'batchTag'='${batchTag}' AND nr.status='RUNNING'),
            (SELECT count(*) FROM outbox o JOIN workflow_runs wr ON wr.id=o.run_id WHERE wr.workspace_id IN (${wsIdsSql}) AND wr.input->>'batchTag'='${batchTag}' AND o.status='PENDING');
        `);
        const [rw, inflight, rn, po] = line.split('|').map(Number);
        if (rw > peakRunningWorkflows) peakRunningWorkflows = rw;
        if (inflight > peakInFlightRuns) peakInFlightRuns = inflight;
        if (rn > peakRunningNodes) peakRunningNodes = rn;
        if (po > peakPendingOutbox) peakPendingOutbox = po;
      } catch {
        // ignore transient sample error
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  })();

  const wallStart = Date.now();
  const submitResults = await Promise.all(
    tasks.map(({ ws, w, idx }) =>
      req(
        ws.session,
        'POST',
        `/api/v1/workspaces/${ws.workspaceId}/workflows/${ws.workflowId}/runs`,
        { input: { batchTag, ws: w, idx } },
        { 'Idempotency-Key': `${batchTag}-w${w}-i${idx}` },
      ),
    ),
  );
  const submitDoneMs = Date.now() - wallStart;
  const accepted = submitResults.filter((r) => r?.run?.id).length;

  let statsDuring = [];
  const deadline = Date.now() + 90_000;
  let capturedMidStats = false;
  while (Date.now() < deadline) {
    const doneRaw = psql(`
      SELECT count(*) FROM workflow_runs
      WHERE workspace_id IN (${wsIdsSql}) AND input->>'batchTag'='${batchTag}'
        AND status IN ('SUCCEEDED','FAILED','CANCELLED','TIMED_OUT');
    `);
    const done = Number(doneRaw || 0);
    if (!capturedMidStats && done >= 5) {
      statsDuring = dockerStatsSnapshot();
      capturedMidStats = true;
    }
    if (done >= totalExpected) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const totalWallMs = Date.now() - wallStart;
  polling = false;
  await sampleLoop;

  const statsRow = psql(`
    SELECT
      count(*),
      coalesce(sum(CASE WHEN status='SUCCEEDED' THEN 1 ELSE 0 END), 0),
      coalesce(sum(CASE WHEN status='FAILED' THEN 1 ELSE 0 END), 0)
    FROM workflow_runs
    WHERE workspace_id IN (${wsIdsSql}) AND input->>'batchTag'='${batchTag}';
  `);
  const [submitted, completed, failed] = statsRow.split('|').map(Number);

  const e2eRaw = psql(`
    SELECT EXTRACT(EPOCH FROM (completed_at - created_at)) * 1000
    FROM workflow_runs
    WHERE workspace_id IN (${wsIdsSql}) AND input->>'batchTag'='${batchTag}' AND completed_at IS NOT NULL
    ORDER BY 1 ASC;
  `);
  const e2eVals = e2eRaw.split(/\r?\n/).filter(Boolean).map(Number).filter(Number.isFinite);

  const retryDupRow = psql(`
    SELECT coalesce(sum(GREATEST(nr.attempt_count - 1, 0)), 0),
           count(*) - count(DISTINCT (nr.run_id, nr.node_id))
    FROM node_runs nr
    JOIN workflow_runs wr ON wr.id = nr.run_id
    WHERE wr.workspace_id IN (${wsIdsSql}) AND wr.input->>'batchTag'='${batchTag}';
  `);
  const [retries, duplicates] = retryDupRow.split('|').map(Number);

  const throughputRunsPerSec = Number(((completed / totalWallMs) * 1000).toFixed(2));
  return {
    replicas,
    trial: trialNum,
    batchTag,
    workspaces: WORKSPACE_COUNT,
    workerConcurrencyPerReplica: 4,
    maxConcurrencyPerWorkspace: 2,
    submitted,
    accepted,
    completed,
    failed,
    retries,
    duplicates,
    submitDoneMs,
    totalWallMs,
    throughputRunsPerSec,
    peakInFlightRuns,
    peakRunningWorkflows,
    peakRunningNodes,
    peakPendingOutbox,
    e2eMs: {
      p50: percentile(e2eVals, 50),
      p95: percentile(e2eVals, 95),
      p99: percentile(e2eVals, 99),
      max: e2eVals.length ? Number(e2eVals[e2eVals.length - 1].toFixed(2)) : null,
    },
    statsDuring: statsDuring.length > 0 ? statsDuring : dockerStatsSnapshot(),
  };
}

async function main() {
  const workspaces = await setupWorkspaces();
  const trials = [];
  for (const [replicas, trial] of [
    [1, 1],
    [2, 1],
    [1, 2],
    [2, 2],
  ]) {
    console.log(`=== Multi-Workspace Trial: replicas=${replicas} trial=${trial} ===`);
    const t = await runTrial(workspaces, replicas, trial);
    trials.push(t);
    console.log(
      `  completed=${t.completed}/${t.submitted} wall=${t.totalWallMs}ms thr=${t.throughputRunsPerSec} runs/s e2e_p50=${t.e2eMs.p50}ms e2e_p95=${t.e2eMs.p95}ms e2e_p99=${t.e2eMs.p99}ms peakRunWf=${t.peakRunningWorkflows} peakRunNodes=${t.peakRunningNodes} peakOutbox=${t.peakPendingOutbox} dup=${t.duplicates} retries=${t.retries}`,
    );
  }

  const avg = (arr) => Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2));
  const w1 = trials.filter((t) => t.replicas === 1);
  const w2 = trials.filter((t) => t.replicas === 2);
  const w1AvgThr = avg(w1.map((t) => t.throughputRunsPerSec));
  const w2AvgThr = avg(w2.map((t) => t.throughputRunsPerSec));
  const speedup = Number((w2AvgThr / Math.max(0.01, w1AvgThr)).toFixed(2));

  const summary = {
    executedAt: new Date().toISOString(),
    workspaceCount: WORKSPACE_COUNT,
    runsPerWorkspace: RUNS_PER_WORKSPACE,
    totalRunsPerTrial: WORKSPACE_COUNT * RUNS_PER_WORKSPACE,
    workerConcurrencyPerReplica: 4,
    maxConcurrencyPerWorkspace: 2,
    w1AvgThroughputRunsPerSec: w1AvgThr,
    w2AvgThroughputRunsPerSec: w2AvgThr,
    speedupRatio: speedup,
    w1AvgE2eP95Ms: avg(w1.map((t) => t.e2eMs.p95)),
    w2AvgE2eP95Ms: avg(w2.map((t) => t.e2eMs.p95)),
    trials,
  };

  fs.mkdirSync(path.dirname(RESULTS_PATH), { recursive: true });
  fs.writeFileSync(RESULTS_PATH, JSON.stringify(summary, null, 2));
  console.log('SUMMARY:', JSON.stringify({ w1AvgThr, w2AvgThr, speedupRatio: speedup }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
