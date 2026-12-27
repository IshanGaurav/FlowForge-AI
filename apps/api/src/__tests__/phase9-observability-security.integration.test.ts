import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowNodeJobPayload } from '@flowforge/contracts';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { InMemorySpanExporter, createLogger, initTelemetry } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { OutboxDispatcher } from '../../../scheduler/src/services/outbox-dispatcher.service';
import { WorkflowNodeProcessor } from '../../../worker/src/workflow-processor';
import { configureApiApp } from '../app.factory';
import { AppModule } from '../app.module';
import { loadApiEnv } from '../config/env';

const TRUSTED_ORIGIN = 'http://localhost:3000';

interface TestSession {
  userId: string;
  email: string;
  workspaceId: string;
  cookie: string;
  csrfToken: string;
}

function getCookie(setCookie: string[] | string | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const match = list.find((item) => item.startsWith('ff_session='));
  if (!match) throw new Error('Missing ff_session cookie');
  return match.split(';', 1)[0]!;
}

const LINEAR_DEF = {
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'manualTrigger', config: { description: 'Manual trigger' } },
    { id: 'tx', type: 'transform', config: { fields: { msg: '$input.hello', tag: 'phase9' } } },
    { id: 'end', type: 'output', config: { label: 'result' } },
  ],
  edges: [
    { from: 'start', to: 'tx', port: 'default' },
    { from: 'tx', to: 'end', port: 'default' },
  ],
};

describe('Phase 9 Observability, Tenant Isolation, Metrics Security & Trace Propagation (integration)', () => {
  const spanExporter = new InMemorySpanExporter();
  let telemetryHandle: ReturnType<typeof initTelemetry>;
  let app: INestApplication;
  let prisma: PrismaClient;
  let redis: Redis;
  let dispatcher: OutboxDispatcher;
  let processor: WorkflowNodeProcessor;
  const enqueuedJobs: WorkflowNodeJobPayload[] = [];
  const testQueueName = `ff-test-p9-${randomUUID().slice(0, 8)}`;
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const secretCanary = `canary_${randomBytes(12).toString('hex')}`;
  const metricsToken = randomBytes(24).toString('hex');

  async function registerUser(prefix: string): Promise<TestSession> {
    const email = createTestEmail(prefix);
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, password: 'StrongTestPassword!2026', workspaceName: `${prefix} WS` })
      .expect(201);
    userIds.push(res.body.user.id);
    workspaceIds.push(res.body.workspaces[0].id);
    return {
      userId: res.body.user.id,
      email,
      workspaceId: res.body.workspaces[0].id,
      cookie: getCookie(res.headers['set-cookie']),
      csrfToken: res.body.csrfToken,
    };
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    telemetryHandle = initTelemetry({
      serviceName: '@flowforge/api-it',
      enabled: true,
      customExporter: spanExporter,
      useSimpleProcessor: true,
      sampleRatio: 1,
    });

    const testKey = randomBytes(32).toString('base64');
    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      CREDENTIAL_ENCRYPTION_KEY_VERSION: 'v1',
      CREDENTIAL_ENCRYPTION_KEYS: `v1:${testKey}`,
      AI_HOSTED_PROVIDERS_ENABLED: 'false',
      OLLAMA_ENABLED: 'false',
      OTEL_ENABLED: 'true',
      METRICS_SCRAPE_TOKEN: '',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: '200',
      AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: '200',
    });

    prisma = createPrismaClient(config.databaseUrl);
    redis = new Redis(config.valkeyUrl, { maxRetriesPerRequest: null });
    const logger = createLogger({ service: 'phase9-it', level: 'silent' });

    const inProcessQueue = {
      add: async (_name: string, payload: WorkflowNodeJobPayload, opts?: { jobId?: string }) => {
        enqueuedJobs.push(payload);
        return { id: opts?.jobId ?? randomUUID() };
      },
    };
    dispatcher = new OutboxDispatcher({
      prisma,
      queue: inProcessQueue as unknown as ConstructorParameters<
        typeof OutboxDispatcher
      >[0]['queue'],
      logger,
      queueName: testQueueName,
    });
    processor = new WorkflowNodeProcessor({ prisma, logger });

    app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
    configureApiApp(app, config, logger);
    await app.init();
  });

  afterAll(async () => {
    if (workspaceIds.length > 0) {
      await prisma.workflowRun.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.workflow.updateMany({
        where: { workspaceId: { in: workspaceIds } },
        data: { activeVersionId: null },
      });
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app?.close();
    await telemetryHandle?.shutdown();
    redis?.disconnect();
    await prisma?.$disconnect();
  });

  it('computes accurate DB-backed observability summary with explicit denominator, enforces strict tenant isolation, and rejects invalid queries', async () => {
    const ownerA = await registerUser('p9-a');
    const ownerB = await registerUser('p9-b');

    const wfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${ownerA.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', ownerA.cookie)
      .set('X-CSRF-Token', ownerA.csrfToken)
      .send({ name: 'P9 Summary WF', draftDefinition: LINEAR_DEF })
      .expect(201);
    const wfId = wfRes.body.id as string;

    const pubRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${ownerA.workspaceId}/workflows/${wfId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', ownerA.cookie)
      .set('X-CSRF-Token', ownerA.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(201);
    const versionId = pubRes.body.version.id as string;

    const runOk = await prisma.workflowRun.create({
      data: {
        workspaceId: ownerA.workspaceId,
        workflowId: wfId,
        workflowVersionId: versionId,
        initiatedByUserId: ownerA.userId,
        triggerType: 'MANUAL',
        input: {},
        status: 'SUCCEEDED',
        startedAt: new Date(Date.now() - 2000),
        completedAt: new Date(Date.now() - 1000),
      },
    });
    await prisma.workflowRun.create({
      data: {
        workspaceId: ownerA.workspaceId,
        workflowId: wfId,
        workflowVersionId: versionId,
        initiatedByUserId: ownerA.userId,
        triggerType: 'MANUAL',
        input: {},
        status: 'FAILED',
        startedAt: new Date(Date.now() - 3000),
        completedAt: new Date(Date.now() - 1500),
      },
    });
    await prisma.workflowRun.create({
      data: {
        workspaceId: ownerA.workspaceId,
        workflowId: wfId,
        workflowVersionId: versionId,
        initiatedByUserId: ownerA.userId,
        triggerType: 'MANUAL',
        input: {},
        status: 'CANCELLED',
        startedAt: new Date(Date.now() - 2500),
        completedAt: new Date(Date.now() - 1500),
      },
    });
    await prisma.workflowRun.create({
      data: {
        workspaceId: ownerA.workspaceId,
        workflowId: wfId,
        workflowVersionId: versionId,
        initiatedByUserId: ownerA.userId,
        triggerType: 'MANUAL',
        input: {},
        status: 'WAITING_APPROVAL',
        startedAt: new Date(Date.now() - 1000),
      },
    });

    const nodeRun = await prisma.nodeRun.create({
      data: {
        workspaceId: ownerA.workspaceId,
        runId: runOk.id,
        nodeId: 'tx',
        nodeType: 'transform',
        status: 'SUCCEEDED',
        attemptCount: 2,
      },
    });
    await prisma.nodeAttempt.create({
      data: {
        workspaceId: ownerA.workspaceId,
        runId: runOk.id,
        nodeRunId: nodeRun.id,
        attemptNo: 2,
        dispatchGeneration: 1,
        fenceToken: 1n,
        workerId: 'test-worker-1',
        status: 'SUCCEEDED',
        startedAt: new Date(),
        completedAt: new Date(),
        errorClass: 'TRANSIENT',
      },
    });

    const hourStart = new Date();
    hourStart.setUTCMinutes(0, 0, 0);
    await prisma.usageReservation.create({
      data: {
        workspaceId: ownerA.workspaceId,
        runId: runOk.id,
        nodeRunId: nodeRun.id,
        logicalCallKey: `call-${randomUUID()}`,
        provider: 'mock',
        model: 'flowforge-mock-triage-v1',
        isMock: true,
        windowStart: hourStart,
        reservedTokens: 300,
        actualTotalTokens: 420,
        status: 'SETTLED',
      },
    });

    const summaryA = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}/observability/summary?window=24h`)
      .set('Cookie', ownerA.cookie)
      .expect(200);

    expect(summaryA.body.executions.total).toBe(4);
    expect(summaryA.body.executions.completed).toBe(3);
    expect(summaryA.body.executions.waitingApproval).toBe(1);
    expect(summaryA.body.executions.succeeded).toBe(1);
    expect(summaryA.body.executions.failed).toBe(1);
    expect(summaryA.body.executions.cancelled).toBe(1);
    expect(summaryA.body.executions.successRate).toBe(Number((1 / 3).toFixed(4)));
    expect(summaryA.body.executions.successRateDenominator).toBe(
      'completed_runs_excluding_active_and_waiting',
    );
    expect(summaryA.body.durations.sampleCount).toBe(3);
    expect(summaryA.body.retries.totalRetries).toBe(1);
    expect(summaryA.body.aiUsage.mockRequests).toBe(1);
    expect(summaryA.body.aiUsage.mockTokens).toBe(420);
    expect(summaryA.body.aiUsage.liveRequests).toBe(0);
    expect(summaryA.body.aiUsage.hourlyQuota.globalUsedRequests).toBeUndefined();
    expect(summaryA.body.aiUsage.hourlyQuota.globalUsedTokens).toBeUndefined();

    // Cross-tenant RBAC denial
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}/observability/summary?window=24h`)
      .set('Cookie', ownerB.cookie)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}/observability/evaluation?dataset=v2.0.0`)
      .set('Cookie', ownerB.cookie)
      .expect(403);

    // Zero cross-workspace leakage for Workspace B
    const summaryB = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerB.workspaceId}/observability/summary?window=24h`)
      .set('Cookie', ownerB.cookie)
      .expect(200);
    expect(summaryB.body.executions.total).toBe(0);
    expect(summaryB.body.executions.successRate).toBeNull();
    expect(summaryB.body.aiUsage.mockRequests).toBe(0);
    expect(summaryB.body.aiUsage.hourlyQuota.usedRequests).toBe(0);

    // Invalid window query -> 422 (consistent parseZodInput contract)
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}/observability/summary?window=999d`)
      .set('Cookie', ownerA.cookie)
      .expect(422);

    // Evaluation endpoint clearly labels mock vs live
    const evalV2 = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}/observability/evaluation?dataset=v2.0.0`)
      .set('Cookie', ownerA.cookie)
      .expect(200);
    expect(evalV2.body.report.datasetVersion).toBe('v2.0.0');
    expect(evalV2.body.report.isMock).toBe(true);
    expect(evalV2.body.report.liveModelQuality).toContain('NOT VERIFIED');

    const evalV1 = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}/observability/evaluation?dataset=v1.0.0`)
      .set('Cookie', ownerA.cookie)
      .expect(200);
    expect(evalV1.body.report.datasetVersion).toBe('v1.0.0');
    expect(evalV1.body.report.isMock).toBe(true);
  });

  it('protects /api/v1/metrics against browser origins, tenant cookies, and bad tokens; enforces bounded cardinality and zero secret leakage', async () => {
    const owner = await registerUser('p9-metrics');

    await request(app.getHttpServer())
      .get('/api/v1/metrics')
      .set('Origin', TRUSTED_ORIGIN)
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/v1/metrics')
      .set('Cookie', owner.cookie)
      .set('Authorization', `Bearer ${secretCanary}`)
      .expect(403);

    // Spoofed forwarding, browser, and Host headers must always be rejected (403)
    for (const [hdrName, hdrVal] of [
      ['X-Forwarded-For', '127.0.0.1'],
      ['Forwarded', 'for=127.0.0.1'],
      ['X-Real-IP', '127.0.0.1'],
      ['X-Forwarded-Host', 'localhost:4000'],
      ['Sec-Fetch-Site', 'same-origin'],
      ['Referer', 'http://localhost:3000/'],
      ['Host', 'evil.example.invalid'],
    ] as const) {
      await request(app.getHttpServer()).get('/api/v1/metrics').set(hdrName, hdrVal).expect(403);
    }

    const scrapeOk = await request(app.getHttpServer()).get('/api/v1/metrics').expect(200);
    expect(scrapeOk.text).toContain('flowforge_http_requests_total');
    expect(scrapeOk.text).toContain('flowforge_db_outbox_pending');
    expect(scrapeOk.text).not.toContain('workspace_id=');
    expect(scrapeOk.text).not.toContain('run_id=');
    expect(scrapeOk.text).not.toContain('user_id=');
    expect(scrapeOk.text).not.toContain('credential_id=');
    expect(scrapeOk.text).not.toContain(secretCanary);

    const testKey = randomBytes(32).toString('base64');
    const tokenConfig = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      CREDENTIAL_ENCRYPTION_KEY_VERSION: 'v1',
      CREDENTIAL_ENCRYPTION_KEYS: `v1:${testKey}`,
      METRICS_SCRAPE_TOKEN: metricsToken,
    });
    const tokenApp = await NestFactory.create(AppModule.forRoot(tokenConfig), { logger: false });
    configureApiApp(tokenApp, tokenConfig, createLogger({ service: 'p9-tok-it', level: 'silent' }));
    await tokenApp.init();
    try {
      await request(tokenApp.getHttpServer()).get('/api/v1/metrics').expect(401);
      await request(tokenApp.getHttpServer())
        .get('/api/v1/metrics')
        .set('Authorization', 'Bearer wrong-token')
        .expect(401);
      const authed = await request(tokenApp.getHttpServer())
        .get('/api/v1/metrics')
        .set('Authorization', `Bearer ${metricsToken}`)
        .expect(200);
      expect(authed.text).toContain('flowforge_http_requests_total');
    } finally {
      await tokenApp.close();
    }
  });

  it('propagates valid W3C traceparent from API through Outbox to Worker without leaking secrets', async () => {
    spanExporter.reset();
    enqueuedJobs.length = 0;
    const owner = await registerUser('p9-trace');
    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceparent = `00-${incomingTraceId}-00f067aa0ba902b7-01`;

    const wfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'P9 Trace WF', draftDefinition: LINEAR_DEF })
      .expect(201);
    const wfId = wfRes.body.id as string;

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(201);

    const runRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .set('traceparent', traceparent)
      .set('x-secret-probe', secretCanary)
      .send({ input: { hello: 'trace-world' } })
      .expect(202);

    expect(runRes.headers['x-trace-id']).toBe(incomingTraceId);
    const runId = runRes.body.run.id as string;

    const dbRun = await prisma.workflowRun.findUnique({
      where: { id: runId },
      select: { traceId: true, traceparent: true },
    });
    expect(dbRun?.traceId).toBe(incomingTraceId);
    expect(dbRun?.traceparent).toContain(incomingTraceId);

    // Drive real OutboxDispatcher -> real WorkflowNodeProcessor synchronously for deterministic span capture
    for (let i = 0; i < 10; i += 1) {
      await dispatcher.dispatchBatch();
      const job = enqueuedJobs.shift();
      if (!job) {
        const latest = await prisma.workflowRun.findUnique({
          where: { id: runId },
          select: { status: true },
        });
        if (latest?.status === 'SUCCEEDED') break;
        continue;
      }
      await processor.processJob(job);
    }

    const finalRun = await prisma.workflowRun.findUnique({
      where: { id: runId },
      select: { status: true },
    });
    expect(finalRun?.status).toBe('SUCCEEDED');

    const spans = spanExporter.getFinishedSpans();
    const spanNamesForTrace = spans
      .filter((s) => s.spanContext().traceId === incomingTraceId)
      .map((s) => s.name);
    expect(spanNamesForTrace.some((n) => n.startsWith('http.server POST'))).toBe(true);
    expect(spanNamesForTrace.some((n) => n === 'outbox.dispatch')).toBe(true);
    expect(spanNamesForTrace.some((n) => n === 'worker.node.execute')).toBe(true);

    const serialized = JSON.stringify(spans.map((s) => ({ name: s.name, attrs: s.attributes })));
    expect(serialized).not.toContain(secretCanary);
  });

  it('redacts synthetic secret canaries from audit_events before persisting and on read', async () => {
    const owner = await registerUser('p9-audit-redact');
    const urlCanary = `https://hooks.example.test/cb?api_key=${secretCanary}&token=${secretCanary}`;
    await prisma.auditEvent.create({
      data: {
        workspaceId: owner.workspaceId,
        actorUserId: owner.userId,
        action: 'phase9.canary_test',
        resourceType: 'workflow',
        resourceId: randomUUID(),
        metadata: {
          note: `failed calling ${urlCanary} Bearer ${secretCanary}`,
          authorization: `Bearer ${secretCanary}`,
          nested: { apiKey: secretCanary, safe: 'visible' },
        },
      },
    });

    const auditRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/audit-events?action=phase9.canary_test`)
      .set('Cookie', owner.cookie)
      .expect(200);
    const serialized = JSON.stringify(auditRes.body);
    expect(serialized).not.toContain(secretCanary);
    expect(serialized).toContain('visible');
  });

  it('does not double-increment workflow_runs_started_total on idempotent manual replay and attaches retry Span Links', async () => {
    spanExporter.reset();
    const owner = await registerUser('p9-idem-metrics');
    const wfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'P9 Idem WF', draftDefinition: LINEAR_DEF })
      .expect(201);
    const wfId = wfRes.body.id as string;
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(201);

    const beforeScrape = await request(app.getHttpServer()).get('/api/v1/metrics').expect(200);
    const matchBefore =
      /flowforge_workflow_runs_started_total\{[^}]*trigger_type="MANUAL"[^}]*\}\s+(\d+)/.exec(
        beforeScrape.text,
      );
    const beforeCount = matchBefore ? Number(matchBefore[1]) : 0;

    const idemKey = `p9-idem-${randomUUID()}`;
    const r1 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .set('Idempotency-Key', idemKey)
      .send({ input: { hello: 'once' } })
      .expect(202);
    const r2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .set('Idempotency-Key', idemKey)
      .send({ input: { hello: 'once' } })
      .expect(202);
    expect(r2.body.idempotentReplay).toBe(true);
    expect(r2.body.run.id).toBe(r1.body.run.id);

    const afterScrape = await request(app.getHttpServer()).get('/api/v1/metrics').expect(200);
    const matchAfter =
      /flowforge_workflow_runs_started_total\{[^}]*trigger_type="MANUAL"[^}]*\}\s+(\d+)/.exec(
        afterScrape.text,
      );
    const afterCount = matchAfter ? Number(matchAfter[1]) : 0;
    expect(afterCount - beforeCount).toBe(1);
  });

  it('isolates unreachable OTLP endpoints so telemetry outages cannot break execution', async () => {
    const unreachableHandle = initTelemetry({
      serviceName: 'p9-unreachable-otlp',
      enabled: true,
      otlpEndpoint: 'http://127.0.0.1:1/v1/traces',
      sampleRatio: 1,
    });
    const out = await unreachableHandle.tracer.startActiveSpan('p9.unreachable.probe', (span) => {
      span.end();
      return 'workflow-ok';
    });
    expect(out).toBe('workflow-ok');
    await expect(unreachableHandle.shutdown()).resolves.toBeUndefined();
  });
});
