import { spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Orchestrates Phase 10 reproducible k6 benchmarks against the isolated stack:
 *   - Scenario 1: Lightweight authenticated reads (10, 25, 50, 100 req/s)
 *   - Scenario 2: Workflow ingestion latency (manual & signed webhook + duplicate idempotency)
 *   - Scenario 3: Concurrent lightweight DAG execution (10, 25, 50, 100 concurrent submissions)
 *   - Scenario 4: Representative mock AI + MCP workflow & governed approval+effect workflow
 *   - Scenario 5: Worker scale-out comparison (1 worker replica vs 2 worker replicas)
 *   - Scenario 6: Sustained baseline + burst workload with CPU/RAM, DB conn, and Valkey memory sampling
 *
 * Uses pinned `grafana/k6:1.0.0` container attached strictly to `flowforge-isolated_isolated_net`.
 * NEVER touches developer containers or prints secrets.
 */

const PROJECT = 'flowforge-isolated';
const COMPOSE_FILE = 'infra/docker-compose.isolated.yml';
const ENV_FILE = '.env.isolated';
const NETWORK = 'flowforge-isolated_isolated_net';
const K6_IMAGE = 'grafana/k6:1.0.0';
const API_BASE = 'http://127.0.0.1:14000';
const RESULTS_DIR = path.resolve(process.cwd(), 'benchmarks', 'results');
const CONTEXT_PATH = path.join(RESULTS_DIR, 'fixture-context.json');
const SUMMARY_PATH = path.join(RESULTS_DIR, 'summary.json');

function compose(args, opts = {}) {
  return execFileSync(
    'docker',
    ['compose', '-p', PROJECT, '--env-file', ENV_FILE, '-f', COMPOSE_FILE, ...args],
    {
      encoding: 'utf8',
      stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'],
    },
  );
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

function valkeyInfoMemory() {
  try {
    const out = compose(['exec', '-T', 'valkey', 'valkey-cli', 'INFO', 'memory']);
    const used = /used_memory:(\d+)/.exec(out)?.[1] ?? null;
    const peak = /used_memory_peak:(\d+)/.exec(out)?.[1] ?? null;
    return { usedBytes: used ? Number(used) : null, peakBytes: peak ? Number(peak) : null };
  } catch {
    return { usedBytes: null, peakBytes: null };
  }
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

function runK6(scriptRel, envMap, summaryFileName) {
  const outContainer = `/results/${summaryFileName}`;
  const outHost = path.join(RESULTS_DIR, summaryFileName);
  const envArgs = [];
  for (const [k, v] of Object.entries(envMap)) {
    envArgs.push('-e', `${k}=${v}`);
  }
  const cwd = process.cwd().replace(/\\/g, '/');
  const startedAt = Date.now();
  const proc = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      NETWORK,
      '-v',
      `${cwd}/benchmarks:/benchmarks:ro`,
      '-v',
      `${cwd}/benchmarks/results:/results`,
      ...envArgs,
      K6_IMAGE,
      'run',
      '--summary-export',
      outContainer,
      `/benchmarks/${scriptRel}`,
    ],
    { encoding: 'utf8' },
  );
  const elapsedMs = Date.now() - startedAt;
  const summary = fs.existsSync(outHost) ? JSON.parse(fs.readFileSync(outHost, 'utf8')) : null;
  const metrics = summary?.metrics ?? {};
  const dur = metrics.http_req_duration ?? {};
  const reqs = metrics.http_reqs ?? {};
  const checks = metrics.checks ?? {};
  const dropped = metrics.dropped_iterations?.count ?? 0;
  return {
    script: scriptRel,
    exitCode: proc.status,
    elapsedMs,
    requests: reqs.count ?? 0,
    rps: reqs.rate !== undefined ? Number(reqs.rate.toFixed(2)) : 0,
    p50Ms: dur.med !== undefined ? Number(dur.med.toFixed(2)) : null,
    p90Ms: dur['p(90)'] !== undefined ? Number(dur['p(90)'].toFixed(2)) : null,
    p95Ms: dur['p(95)'] !== undefined ? Number(dur['p(95)'].toFixed(2)) : null,
    p99Ms: dur['p(99)'] !== undefined ? Number(dur['p(99)'].toFixed(2)) : null,
    maxMs: dur.max !== undefined ? Number(dur.max.toFixed(2)) : null,
    checkPassRate:
      checks.passes !== undefined
        ? Number(
            ((checks.passes / Math.max(1, checks.passes + (checks.fails ?? 0))) * 100).toFixed(2),
          )
        : null,
    droppedIterations: dropped,
    customCounters: {
      accepted: metrics.ff_ingest_accepted?.count ?? null,
      rateLimited429: metrics.ff_ingest_429?.count ?? null,
      conflicts409: metrics.ff_ingest_409?.count ?? null,
      errors: metrics.ff_ingest_errors?.count ?? null,
    },
    stderrTail: proc.status !== 0 ? (proc.stderr ?? '').slice(-400) : '',
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function waitForBatchDrain(workspaceId, batchTag, expectedCount, timeoutMs = 120000) {
  const start = Date.now();
  const deadline = start + timeoutMs;
  let maxRunning = 0;
  let maxReady = 0;
  while (Date.now() < deadline) {
    const countsRaw = psql(
      `SELECT status, count(*) FROM workflow_runs WHERE workspace_id='${workspaceId}' AND input->>'batchTag'='${batchTag}' GROUP BY status;`,
    );
    const map = {};
    for (const line of countsRaw.split(/\r?\n/).filter(Boolean)) {
      const [st, cnt] = line.split('|');
      map[st] = Number(cnt);
    }
    const running = map.RUNNING ?? 0;
    const pending = (map.QUEUED ?? 0) + (map.PENDING ?? 0);
    if (running > maxRunning) maxRunning = running;
    if (pending > maxReady) maxReady = pending;
    const terminal =
      (map.SUCCEEDED ?? 0) + (map.FAILED ?? 0) + (map.CANCELLED ?? 0) + (map.TIMED_OUT ?? 0);
    if (terminal >= expectedCount) {
      return {
        drainMs: Date.now() - start,
        statusCounts: map,
        peakSimultaneousRunning: maxRunning,
        peakQueued: maxReady,
      };
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const finalRaw = psql(
    `SELECT status, count(*) FROM workflow_runs WHERE workspace_id='${workspaceId}' AND input->>'batchTag'='${batchTag}' GROUP BY status;`,
  );
  return {
    drainMs: Date.now() - start,
    timedOut: true,
    finalRaw,
    peakSimultaneousRunning: maxRunning,
    peakQueued: maxReady,
  };
}

function collectBatchTimings(workspaceId, batchTag) {
  const row = psql(`
    SELECT
      count(*),
      coalesce(sum(CASE WHEN status='SUCCEEDED' THEN 1 ELSE 0 END), 0),
      coalesce(sum(CASE WHEN status='FAILED' THEN 1 ELSE 0 END), 0)
    FROM workflow_runs
    WHERE workspace_id='${workspaceId}' AND input->>'batchTag'='${batchTag}';
  `);
  const [totalRuns, succeededRuns, failedRuns] = row.split('|').map(Number);

  const e2eRaw = psql(`
    SELECT EXTRACT(EPOCH FROM (completed_at - created_at)) * 1000
    FROM workflow_runs
    WHERE workspace_id='${workspaceId}' AND input->>'batchTag'='${batchTag}' AND completed_at IS NOT NULL
    ORDER BY 1 ASC;
  `);
  const e2eValues = e2eRaw.split(/\r?\n/).filter(Boolean).map(Number).filter(Number.isFinite);

  const queueWaitRaw = psql(`
    SELECT EXTRACT(EPOCH FROM (started_at - created_at)) * 1000
    FROM workflow_runs
    WHERE workspace_id='${workspaceId}' AND input->>'batchTag'='${batchTag}' AND started_at IS NOT NULL
    ORDER BY 1 ASC;
  `);
  const queueWaitValues = queueWaitRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .map(Number)
    .filter(Number.isFinite);

  const nodeExecRaw = psql(`
    SELECT EXTRACT(EPOCH FROM (nr.completed_at - nr.started_at)) * 1000
    FROM node_runs nr
    JOIN workflow_runs wr ON wr.id = nr.run_id
    WHERE wr.workspace_id='${workspaceId}' AND wr.input->>'batchTag'='${batchTag}'
      AND nr.started_at IS NOT NULL AND nr.completed_at IS NOT NULL
    ORDER BY 1 ASC;
  `);
  const nodeExecValues = nodeExecRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .map(Number)
    .filter(Number.isFinite);

  const retriesRaw = psql(`
    SELECT coalesce(sum(GREATEST(nr.attempt_count - 1, 0)), 0),
           count(*) - count(DISTINCT (nr.run_id, nr.node_id))
    FROM node_runs nr
    JOIN workflow_runs wr ON wr.id = nr.run_id
    WHERE wr.workspace_id='${workspaceId}' AND wr.input->>'batchTag'='${batchTag}';
  `);
  const [totalRetries, duplicateNodeRuns] = retriesRaw.split('|').map(Number);

  const activeDbConns = Number(
    psql(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database();`) || 0,
  );

  return {
    totalRuns,
    succeededRuns,
    failedRuns,
    totalRetries,
    duplicateNodeRuns,
    activeDbConns,
    e2eMs: {
      p50: percentile(e2eValues, 50),
      p95: percentile(e2eValues, 95),
      p99: percentile(e2eValues, 99),
      max: e2eValues.length ? Number(e2eValues[e2eValues.length - 1].toFixed(2)) : null,
    },
    queueToStartMs: {
      p50: percentile(queueWaitValues, 50),
      p95: percentile(queueWaitValues, 95),
      p99: percentile(queueWaitValues, 99),
    },
    nodeExecMs: {
      p50: percentile(nodeExecValues, 50),
      p95: percentile(nodeExecValues, 95),
      p99: percentile(nodeExecValues, 99),
    },
  };
}

async function apiReq(ctx, method, apiPath, body) {
  const res = await fetch(`${API_BASE}${apiPath}`, {
    method,
    headers: {
      Origin: ctx.origin,
      Cookie: ctx.sessionCookie,
      ...(method !== 'GET' ? { 'X-CSRF-Token': ctx.csrfToken } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok)
    throw new Error(`${method} ${apiPath} -> HTTP ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

async function waitRun(ctx, runId, target, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await apiReq(ctx, 'GET', `/api/v1/workspaces/${ctx.workspaceId}/runs/${runId}`);
    if (r.status === target) return r;
    if (['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(r.status) && r.status !== target) {
      throw new Error(`Run ${runId} hit unexpected status ${r.status}`);
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  throw new Error(`Timed out waiting for ${runId} -> ${target}`);
}

async function runScenario4(ctx) {
  // Mock AI + MCP workflow (5 sequential runs)
  const aiDurations = [];
  for (let i = 0; i < 5; i += 1) {
    const t0 = Date.now();
    const created = await apiReq(
      ctx,
      'POST',
      `/api/v1/workspaces/${ctx.workspaceId}/workflows/${ctx.aiWorkflowId}/runs`,
      {
        input: {
          repository: 'acme-org/flowforge-bench',
          issueNumber: 200 + i,
          title: `Benchmark issue ${i}`,
          body: 'Deterministic mock AI + MCP benchmark run',
        },
      },
    );
    await waitRun(ctx, created.run.id, 'SUCCEEDED', 45000);
    aiDurations.push(Date.now() - t0);
  }
  aiDurations.sort((a, b) => a - b);

  // Governed approval + fixture effect workflow (3 runs, excluding human wait time)
  const govPrePauseMs = [];
  const govPostApproveMs = [];
  for (let i = 0; i < 3; i += 1) {
    const t0 = Date.now();
    const created = await apiReq(
      ctx,
      'POST',
      `/api/v1/workspaces/${ctx.workspaceId}/workflows/${ctx.governedWorkflowId}/runs`,
      {
        input: { iteration: i },
      },
    );
    await waitRun(ctx, created.run.id, 'WAITING_APPROVAL', 45000);
    govPrePauseMs.push(Date.now() - t0);

    const list = await apiReq(
      ctx,
      'GET',
      `/api/v1/workspaces/${ctx.workspaceId}/approvals?status=PENDING`,
    );
    const app = list.approvals.find((a) => a.runId === created.run.id);
    const tApprove = Date.now();
    await apiReq(
      ctx,
      'POST',
      `/api/v1/workspaces/${ctx.workspaceId}/approvals/${app.id}/decision`,
      {
        decision: 'APPROVE',
        expectedProposalDigest: app.proposalDigest,
        reason: 'Benchmark automated approval',
      },
    );
    await waitRun(ctx, created.run.id, 'SUCCEEDED', 45000);
    govPostApproveMs.push(Date.now() - tApprove);
  }
  govPrePauseMs.sort((a, b) => a - b);
  govPostApproveMs.sort((a, b) => a - b);

  return {
    mockAiMcpRuns: aiDurations.length,
    mockAiMcpE2eMs: {
      p50: percentile(aiDurations, 50),
      p95: percentile(aiDurations, 95),
      samples: aiDurations,
    },
    governedApprovalRuns: govPrePauseMs.length,
    governedPrePauseMs: {
      p50: percentile(govPrePauseMs, 50),
      samples: govPrePauseMs,
    },
    governedPostApproveToSucceededMs: {
      p50: percentile(govPostApproveMs, 50),
      samples: govPostApproveMs,
    },
  };
}

async function runScalingTrial(ctx, replicas, concurrency = 40) {
  compose(['up', '-d', '--no-deps', '--scale', `worker=${replicas}`, 'worker']);
  // Give workers a brief moment to register with Valkey/Postgres
  await new Promise((r) => setTimeout(r, 3000));
  const batchTag = `scale-w${replicas}-${crypto.randomBytes(3).toString('hex')}`;
  const wallStart = Date.now();
  const k6 = runK6(
    'scenarios/03-concurrent-dags.js',
    {
      BASE_URL: 'http://api:4000',
      ORIGIN: ctx.origin,
      WORKSPACE_ID: ctx.workspaceId,
      WORKFLOW_ID: ctx.lightWorkflowId,
      SESSION_COOKIE: ctx.sessionCookie,
      CSRF_TOKEN: ctx.csrfToken,
      CONCURRENCY: String(concurrency),
      BATCH_TAG: batchTag,
    },
    `s5-scale-w${replicas}.json`,
  );
  const drain = await waitForBatchDrain(ctx.workspaceId, batchTag, concurrency, 120000);
  const totalWallMs = Date.now() - wallStart;
  const db = collectBatchTimings(ctx.workspaceId, batchTag);
  const throughputRps = Number(((db.succeededRuns / totalWallMs) * 1000).toFixed(2));
  const stats = dockerStatsSnapshot();
  return {
    replicas,
    concurrency,
    k6,
    drain,
    totalWallMs,
    throughputRunsPerSec: throughputRps,
    db,
    stats,
  };
}

async function main() {
  if (!fs.existsSync(CONTEXT_PATH)) {
    throw new Error('Missing fixture context. Run `node benchmarks/setup.mjs` first.');
  }
  const ctx = JSON.parse(fs.readFileSync(CONTEXT_PATH, 'utf8'));
  const results = {
    executedAt: new Date().toISOString(),
    k6Image: K6_IMAGE,
    baselineStats: dockerStatsSnapshot(),
    valkeyMemoryBefore: valkeyInfoMemory(),
    scenario1_authReads: [],
    scenario2_ingestion: {},
    scenario3_concurrentDags: [],
    scenario4_agenticAndGoverned: {},
    scenario5_workerScaling: [],
    scenario6_sustainedBurst: {},
  };

  console.log('=== Scenario 1: Authenticated Reads (10, 25, 50, 100 req/s) ===');
  for (const rps of [10, 25, 50, 100]) {
    const res = runK6(
      'scenarios/01-auth-reads.js',
      {
        BASE_URL: 'http://api:4000',
        WORKSPACE_ID: ctx.workspaceId,
        SESSION_COOKIE: ctx.sessionCookie,
        TARGET_RPS: String(rps),
        DURATION: '15s',
      },
      `s1-reads-${rps}rps.json`,
    );
    results.scenario1_authReads.push({ targetRps: rps, ...res });
    console.log(
      `  ${rps} rps -> achieved=${res.rps} p50=${res.p50Ms}ms p95=${res.p95Ms}ms p99=${res.p99Ms}ms dropped=${res.droppedIterations} pass=${res.checkPassRate}%`,
    );
  }

  console.log('=== Scenario 2: Ingestion Latency (manual, duplicate, signed webhook) ===');
  results.scenario2_ingestion.manual10rps = runK6(
    'scenarios/02-ingestion-latency.js',
    {
      BASE_URL: 'http://api:4000',
      ORIGIN: ctx.origin,
      INGEST_MODE: 'manual',
      WORKSPACE_ID: ctx.workspaceId,
      WORKFLOW_ID: ctx.lightWorkflowId,
      SESSION_COOKIE: ctx.sessionCookie,
      CSRF_TOKEN: ctx.csrfToken,
      TARGET_RPS: '10',
      DURATION: '10s',
    },
    's2-manual-10rps.json',
  );
  results.scenario2_ingestion.duplicateIdempotency = runK6(
    'scenarios/02-ingestion-latency.js',
    {
      BASE_URL: 'http://api:4000',
      ORIGIN: ctx.origin,
      INGEST_MODE: 'duplicate',
      WORKSPACE_ID: ctx.workspaceId,
      WORKFLOW_ID: ctx.lightWorkflowId,
      SESSION_COOKIE: ctx.sessionCookie,
      CSRF_TOKEN: ctx.csrfToken,
      TARGET_RPS: '10',
      DURATION: '5s',
    },
    's2-duplicate.json',
  );
  results.scenario2_ingestion.signedWebhook5rps = runK6(
    'scenarios/02-ingestion-latency.js',
    {
      BASE_URL: 'http://api:4000',
      ORIGIN: ctx.origin,
      INGEST_MODE: 'webhook',
      WEBHOOK_CONNECTION_ID: ctx.webhookConnectionId,
      WEBHOOK_SECRET: ctx.webhookSecret,
      TARGET_RPS: '5',
      DURATION: '15s',
    },
    's2-webhook-5rps.json',
  );
  console.log('  Scenario 2 summary:', JSON.stringify(results.scenario2_ingestion));

  console.log('=== Scenario 3: Concurrent Lightweight DAGs (10, 25, 50, 100) ===');
  for (const concurrency of [10, 25, 50, 100]) {
    const batchTag = `s3-c${concurrency}-${crypto.randomBytes(3).toString('hex')}`;
    const wallStart = Date.now();
    const k6 = runK6(
      'scenarios/03-concurrent-dags.js',
      {
        BASE_URL: 'http://api:4000',
        ORIGIN: ctx.origin,
        WORKSPACE_ID: ctx.workspaceId,
        WORKFLOW_ID: ctx.lightWorkflowId,
        SESSION_COOKIE: ctx.sessionCookie,
        CSRF_TOKEN: ctx.csrfToken,
        CONCURRENCY: String(concurrency),
        BATCH_TAG: batchTag,
      },
      `s3-concurrent-${concurrency}.json`,
    );
    const drain = await waitForBatchDrain(ctx.workspaceId, batchTag, concurrency, 120000);
    const totalWallMs = Date.now() - wallStart;
    const db = collectBatchTimings(ctx.workspaceId, batchTag);
    results.scenario3_concurrentDags.push({ concurrency, totalWallMs, k6, drain, db });
    console.log(
      `  c=${concurrency} -> succeeded=${db.succeededRuns}/${concurrency} wall=${totalWallMs}ms e2e_p50=${db.e2eMs.p50}ms e2e_p95=${db.e2eMs.p95}ms q_p95=${db.queueToStartMs.p95}ms dup=${db.duplicateNodeRuns} retries=${db.totalRetries}`,
    );
  }

  console.log('=== Scenario 4: Mock AI + MCP & Governed Approval Workflows ===');
  results.scenario4_agenticAndGoverned = await runScenario4(ctx);
  console.log('  Scenario 4:', JSON.stringify(results.scenario4_agenticAndGoverned));

  console.log('=== Scenario 5: Worker Scale-Out (1 replica vs 2 replicas) ===');
  const w1 = await runScalingTrial(ctx, 1, 40);
  const w2 = await runScalingTrial(ctx, 2, 40);
  results.scenario5_workerScaling.push(w1, w2);
  console.log(
    `  1 worker: ${w1.throughputRunsPerSec} runs/s, wall=${w1.totalWallMs}ms, e2e_p95=${w1.db.e2eMs.p95}ms`,
  );
  console.log(
    `  2 workers: ${w2.throughputRunsPerSec} runs/s, wall=${w2.totalWallMs}ms, e2e_p95=${w2.db.e2eMs.p95}ms`,
  );

  console.log('=== Scenario 6: Sustained Baseline + Burst ===');
  const burstTag = `s6-burst-${crypto.randomBytes(3).toString('hex')}`;
  const burstStart = Date.now();
  const burstK6 = runK6(
    'scenarios/06-sustained-burst.js',
    {
      BASE_URL: 'http://api:4000',
      ORIGIN: ctx.origin,
      WORKSPACE_ID: ctx.workspaceId,
      WORKFLOW_ID: ctx.lightWorkflowId,
      SESSION_COOKIE: ctx.sessionCookie,
      CSRF_TOKEN: ctx.csrfToken,
      BATCH_TAG: burstTag,
    },
    's6-sustained-burst.json',
  );
  const burstDrain = await waitForBatchDrain(ctx.workspaceId, burstTag, burstK6.requests, 120000);
  const burstDb = collectBatchTimings(ctx.workspaceId, burstTag);
  results.scenario6_sustainedBurst = {
    totalWallMs: Date.now() - burstStart,
    k6: burstK6,
    drain: burstDrain,
    db: burstDb,
    dockerStatsAfter: dockerStatsSnapshot(),
    valkeyMemoryAfter: valkeyInfoMemory(),
  };
  console.log(
    `  burst: submitted=${burstK6.requests} succeeded=${burstDb.succeededRuns} wall=${results.scenario6_sustainedBurst.totalWallMs}ms e2e_p95=${burstDb.e2eMs.p95}ms`,
  );

  // Restore worker replicas back to 1
  compose(['up', '-d', '--no-deps', '--scale', 'worker=1', 'worker']);

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(SUMMARY_PATH, JSON.stringify(results, null, 2));
  console.log(`Saved full benchmark results to ${SUMMARY_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
