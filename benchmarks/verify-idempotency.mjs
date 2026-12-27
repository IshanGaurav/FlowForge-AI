import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

/**
 * Dual Idempotency Verification (Phase 10.1):
 *   1. Identical payload + identical Idempotency-Key (10 requests) -> HTTP 202,
 *      first request creates run (`idempotentReplay: false`), subsequent 9 return
 *      `idempotentReplay: true` referencing the same run ID, PostgreSQL count === 1.
 *   2. Different payload + identical Idempotency-Key -> HTTP 409 Conflict,
 *      PostgreSQL count remains === 1.
 */

const PROJECT = 'flowforge-isolated';
const COMPOSE_FILE = 'infra/docker-compose.isolated.yml';
const ENV_FILE = '.env.isolated';
const API_BASE = (process.env.IDEM_API_URL ?? 'http://127.0.0.1:14000').replace(/\/+$/, '');
const ORIGIN = 'http://127.0.0.1:13000';

const parsed = new URL(API_BASE);
if (!new Set(['127.0.0.1', 'localhost']).has(parsed.hostname)) {
  throw new Error(`Refusing idempotency test against non-loopback host: ${parsed.hostname}`);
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
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function main() {
  const session = { cookie: '', csrf: '' };
  const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const reg = await req(session, 'POST', '/api/v1/auth/register', {
    email: `idem-${suffix}@flowforge-idem.local`,
    password: `IdemPass!${crypto.randomBytes(12).toString('base64url')}`,
    workspaceName: `Idempotency Check ${suffix}`,
  });
  if (reg.status !== 201) throw new Error(`register failed: ${reg.status}`);
  session.csrf = reg.json.csrfToken;
  const wid = reg.json.workspaces[0].id;

  const wf = await req(session, 'POST', `/api/v1/workspaces/${wid}/workflows`, {
    name: 'Idempotency Test DAG',
    draftDefinition: {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', label: 'Start', config: {} },
        {
          id: 't1',
          type: 'transform',
          label: 'Transform',
          config: { fields: { val: '$input.val' } },
        },
        { id: 'out', type: 'output', label: 'Out', config: { label: 'idem' } },
      ],
      edges: [
        { from: 'start', to: 't1', port: 'default' },
        { from: 't1', to: 'out', port: 'default' },
      ],
    },
  });
  await req(session, 'POST', `/api/v1/workspaces/${wid}/workflows/${wf.json.id}/publish`, {
    expectedDraftRevision: wf.json.draftRevision,
  });

  const key = `idem-dual-${suffix}`;
  const samePayload = { input: { val: 'identical-payload-v1' } };

  // 1. 10 concurrent identical requests with identical key
  const identicalResults = await Promise.all(
    Array.from({ length: 10 }, () =>
      req(session, 'POST', `/api/v1/workspaces/${wid}/workflows/${wf.json.id}/runs`, samePayload, {
        'Idempotency-Key': key,
      }),
    ),
  );
  const statuses = identicalResults.map((r) => r.status);
  const runIds = new Set(identicalResults.map((r) => r.json?.run?.id).filter(Boolean));
  const replays = identicalResults.filter((r) => r.json?.idempotentReplay === true).length;
  const dbCountAfterIdentical = Number(
    psql(
      `SELECT count(*) FROM workflow_runs WHERE workspace_id='${wid}' AND idempotency_key='${key}';`,
    ),
  );

  // 2. Conflicting payload with same key
  const conflictRes = await req(
    session,
    'POST',
    `/api/v1/workspaces/${wid}/workflows/${wf.json.id}/runs`,
    { input: { val: 'different-payload-v2' } },
    { 'Idempotency-Key': key },
  );
  const dbCountAfterConflict = Number(
    psql(
      `SELECT count(*) FROM workflow_runs WHERE workspace_id='${wid}' AND idempotency_key='${key}';`,
    ),
  );

  const report = {
    passed:
      statuses.every((s) => s === 202) &&
      runIds.size === 1 &&
      replays === 9 &&
      dbCountAfterIdentical === 1 &&
      conflictRes.status === 409 &&
      dbCountAfterConflict === 1,
    identicalRequests: {
      total: 10,
      all202: statuses.every((s) => s === 202),
      uniqueRunIds: runIds.size,
      createdCount: identicalResults.filter((r) => r.json?.idempotentReplay === false).length,
      replayCount: replays,
      dbRunCount: dbCountAfterIdentical,
    },
    conflictingPayload: {
      status: conflictRes.status,
      dbRunCount: dbCountAfterConflict,
    },
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
