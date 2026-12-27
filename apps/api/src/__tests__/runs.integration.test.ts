import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import Redis from 'ioredis';
import request from 'supertest';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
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
  if (!match) {
    throw new Error('Missing ff_session cookie');
  }
  return match.split(';', 1)[0]!;
}

const EXECUTABLE_LINEAR_DEF = {
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'manualTrigger', config: { description: 'Manual trigger' } },
    { id: 'tx', type: 'transform', config: { fields: { msg: '$input.hello', tag: 'phase4' } } },
    { id: 'end', type: 'output', config: { label: 'result' } },
  ],
  edges: [
    { from: 'start', to: 'tx', port: 'default' },
    { from: 'tx', to: 'end', port: 'default' },
  ],
};

const NON_EXECUTABLE_DEF = {
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'manualTrigger', config: {} },
    {
      id: 'approval',
      type: 'humanApproval',
      config: { summary: 'Approve external action before sending.', expiryMinutes: 60 },
    },
    { id: 'end', type: 'output', config: {} },
  ],
  edges: [
    { from: 'start', to: 'approval', port: 'default' },
    { from: 'approval', to: 'end', port: 'default' },
  ],
};

describe('Execution API, Idempotency, RBAC, DB Constraints & Rerun (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let redis: Redis;
  const userIds: string[] = [];
  const workspaceIds: string[] = [];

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

  async function createAndPublishWorkflow(
    session: TestSession,
    name: string,
    draftDefinition: unknown,
  ): Promise<{ workflowId: string; versionId: string; version: number }> {
    const wfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${session.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ name, draftDefinition })
      .expect(201);

    const workflowId = wfRes.body.id as string;
    const pubRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${session.workspaceId}/workflows/${workflowId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(201);

    return {
      workflowId,
      versionId: pubRes.body.version.id as string,
      version: pubRes.body.version.version as number,
    };
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: '200',
      AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: '200',
    });

    prisma = createPrismaClient(config.databaseUrl);
    redis = new Redis(config.valkeyUrl);

    app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
    configureApiApp(app, config, createLogger({ service: 'runs-it', level: 'silent' }));
    await app.init();
  });

  afterAll(async () => {
    if (workspaceIds.length > 0) {
      await prisma.workflowRun.deleteMany({
        where: { workspaceId: { in: workspaceIds } },
      });
      await prisma.workflow.updateMany({
        where: { workspaceId: { in: workspaceIds } },
        data: { activeVersionId: null },
      });
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    const keys = await redis.keys('ff:rl:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await app.close();
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('creates run atomically (202), writes trigger outbox & events, and enforces scoped idempotency', async () => {
    const owner = await registerUser('runs-idem');
    const wf = await createAndPublishWorkflow(owner, 'Linear Executable', EXECUTABLE_LINEAR_DEF);

    const idemKey = 'manual-idem-key-1';
    const first = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .set('Idempotency-Key', idemKey)
      .send({ input: { hello: 'world' } })
      .expect(202);

    expect(first.body.idempotentReplay).toBe(false);
    expect(first.body.run.status).toBe('QUEUED');
    expect(first.body.run.workflowVersionId).toBe(wf.versionId);

    const runId = first.body.run.id as string;

    // Verify DB records: 3 node_runs (1 READY, 2 PENDING), 2 edge_runs, 1 PENDING outbox, 2 events.
    const [nodeRuns, edgeRuns, outboxRows, events] = await Promise.all([
      prisma.nodeRun.findMany({ where: { runId } }),
      prisma.edgeRun.findMany({ where: { runId } }),
      prisma.outbox.findMany({ where: { runId } }),
      prisma.executionEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } }),
    ]);
    expect(nodeRuns).toHaveLength(3);
    expect(nodeRuns.filter((n) => n.status === 'READY')).toHaveLength(1);
    expect(nodeRuns.filter((n) => n.status === 'PENDING')).toHaveLength(2);
    expect(edgeRuns).toHaveLength(2);
    expect(edgeRuns.every((e) => e.state === 'UNRESOLVED')).toBe(true);
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]!.status).toBe('PENDING');
    expect(events.map((e) => e.type)).toEqual(['run.created', 'node.ready']);

    // Same key + different input -> 409 Conflict.
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .set('Idempotency-Key', idemKey)
      .send({ input: { hello: 'different' } })
      .expect(409);

    // Publish version v2 AFTER original run creation.
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        expectedDraftRevision: 1,
        name: 'Linear Executable v2',
      })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 2 })
      .expect(201);

    // Replay same key without explicit version ID MUST still return original v1 run!
    const replay = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .set('Idempotency-Key', idemKey)
      .send({ input: { hello: 'world' } })
      .expect(202);

    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.run.id).toBe(runId);
    expect(replay.body.run.workflowVersionId).toBe(wf.versionId);

    // Concurrent identical requests must create strictly ONE run.
    const concurrentKey = 'concurrent-manual-key';
    const [r1, r2, r3] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .set('Idempotency-Key', concurrentKey)
        .send({ input: { burst: 1 } }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .set('Idempotency-Key', concurrentKey)
        .send({ input: { burst: 1 } }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .set('Idempotency-Key', concurrentKey)
        .send({ input: { burst: 1 } }),
    ]);

    expect([r1.status, r2.status, r3.status]).toEqual([202, 202, 202]);
    expect(new Set([r1.body.run.id, r2.body.run.id, r3.body.run.id]).size).toBe(1);
    const burstCount = await prisma.workflowRun.count({
      where: {
        workspaceId: owner.workspaceId,
        workflowId: wf.workflowId,
        idempotencyKey: concurrentKey,
      },
    });
    expect(burstCount).toBe(1);
  });

  it('rejects unpublished, archived, and non-executable node workflows clearly', async () => {
    const owner = await registerUser('runs-reject');

    // Unpublished workflow -> 422
    const draftRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'Draft Only', draftDefinition: EXECUTABLE_LINEAR_DEF })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${draftRes.body.id}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: {} })
      .expect(422);

    // Unbound humanApproval node fails strict Phase 8 validation at publish -> 422
    const unboundWfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'Approval WF', draftDefinition: NON_EXECUTABLE_DEF })
      .expect(201);
    const unboundPubRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${unboundWfRes.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(422);
    expect(JSON.stringify(unboundPubRes.body)).toContain('targetActionNodeId');

    // Archived workflow -> 409
    const execWf = await createAndPublishWorkflow(owner, 'To Archive', EXECUTABLE_LINEAR_DEF);
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${owner.workspaceId}/workflows/${execWf.workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${execWf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: {} })
      .expect(409);
  });

  it('enforces RBAC, tenant isolation, revoked membership, rerun version pinning, and DB cross-workflow FK', async () => {
    const owner = await registerUser('runs-owner');
    const viewer = await registerUser('runs-viewer');
    const approver = await registerUser('runs-approver');
    const outsider = await registerUser('runs-outsider');

    const wfA = await createAndPublishWorkflow(owner, 'WF A', EXECUTABLE_LINEAR_DEF);
    const wfB = await createAndPublishWorkflow(owner, 'WF B', EXECUTABLE_LINEAR_DEF);

    // Add viewer and approver to owner's workspace.
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ email: viewer.email, role: 'VIEWER' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ email: approver.email, role: 'APPROVER' })
      .expect(201);

    // VIEWER and APPROVER cannot trigger runs.
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfA.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', viewer.cookie)
      .set('X-CSRF-Token', viewer.csrfToken)
      .send({ input: {} })
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfA.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ input: {} })
      .expect(403);

    // Owner creates a run on wfA v1.
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfA.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: { ok: true } })
      .expect(202);
    const runId = created.body.run.id as string;

    // Outsider cannot read, list, cancel, or rerun.
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}`)
      .set('Cookie', outsider.cookie)
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/cancel`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', outsider.cookie)
      .set('X-CSRF-Token', outsider.csrfToken)
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/rerun`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', outsider.cookie)
      .set('X-CSRF-Token', outsider.csrfToken)
      .send({})
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${outsider.workspaceId}/runs/${runId}`)
      .set('Cookie', outsider.cookie)
      .expect(404);

    // VIEWER and APPROVER cannot cancel or rerun executions.
    for (const member of [viewer, approver]) {
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/cancel`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', member.cookie)
        .set('X-CSRF-Token', member.csrfToken)
        .expect(403);
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/rerun`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', member.cookie)
        .set('X-CSRF-Token', member.csrfToken)
        .send({})
        .expect(403);
    }

    // Invalid run input payload (non-object) returns HTTP 422 via Zod validation.
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfA.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: 'not-an-object' })
      .expect(422);

    // Cyclic workflow graph fails validation (CYCLE_DETECTED) and cannot be published (422).
    const cyclicDef = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'a', type: 'transform', config: { fields: { step: 'a' } } },
        { id: 'b', type: 'transform', config: { fields: { step: 'b' } } },
      ],
      edges: [
        { from: 'start', to: 'a', port: 'default' },
        { from: 'a', to: 'b', port: 'default' },
        { from: 'b', to: 'a', port: 'default' },
      ],
    };
    const cyclicWfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'Cyclic Negative WF', draftDefinition: cyclicDef })
      .expect(201);
    const cyclicValRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${cyclicWfRes.body.id}/validate`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({})
      .expect(200);
    expect(cyclicValRes.body.valid).toBe(false);
    expect(
      (cyclicValRes.body.errors as Array<{ code: string }>).some(
        (e) => e.code === 'CYCLE_DETECTED',
      ),
    ).toBe(true);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${cyclicWfRes.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(422);

    // Viewer can read runs and events (cursor-based).
    const evtRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/events?afterSeq=0&limit=1`)
      .set('Cookie', viewer.cookie)
      .expect(200);
    expect(evtRes.body.events).toHaveLength(1);
    expect(evtRes.body.hasMore).toBe(true);
    expect(evtRes.body.nextAfterSeq).toBe(1);

    // Revoking viewer blocks subsequent reads.
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${owner.workspaceId}/members/${viewer.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}`)
      .set('Cookie', viewer.cookie)
      .expect(403);

    // Rerun preserves original immutable workflowVersionId and records parentRunId.
    const rerun = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/rerun`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .set('Idempotency-Key', 'rerun-key-1')
      .send({})
      .expect(202);
    expect(rerun.body.run.id).not.toBe(runId);
    expect(rerun.body.run.parentRunId).toBe(runId);
    expect(rerun.body.run.workflowVersionId).toBe(wfA.versionId);

    // Cancel before execution begins + duplicate cancel idempotency.
    const cancelFirst = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/cancel`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    expect(cancelFirst.body.status).toBe('CANCELLED');
    expect(cancelFirst.body.stopReason).toBe('USER_CANCELLED');

    const cancelSecond = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/cancel`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    expect(cancelSecond.body.status).toBe('CANCELLED');

    // DB-level invariant: wfA run MUST reject wfB's version ID even inside same workspace.
    await expect(
      prisma.workflowRun.create({
        data: {
          workspaceId: owner.workspaceId,
          workflowId: wfA.workflowId,
          workflowVersionId: wfB.versionId,
          triggerType: 'MANUAL',
          input: {},
          status: 'QUEUED',
        },
      }),
    ).rejects.toThrow();

    // DB-level invariant: deleting a referenced active workflow version is restricted.
    await expect(prisma.workflowVersion.delete({ where: { id: wfA.versionId } })).rejects.toThrow();
  });

  it('prevents deleting historical non-active version specifically due to fk_workflow_runs_ws_wf_version', async () => {
    const owner = await registerUser('runs-hist-fk');
    const wf = await createAndPublishWorkflow(
      owner,
      'Historical Version WF',
      EXECUTABLE_LINEAR_DEF,
    );

    // Execute v1 so a WorkflowRun holds a reference to v1.
    const runRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: { version: 1 } })
      .expect(202);
    expect(runRes.body.run.workflowVersionId).toBe(wf.versionId);

    // Update draft and publish v2 so v1 is NO LONGER the active version.
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1, name: 'Historical Version WF v2' })
      .expect(200);

    const v2Res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 2 })
      .expect(201);

    const v2Id = v2Res.body.version.id as string;
    expect(v2Id).not.toBe(wf.versionId);

    const updatedWf = await prisma.workflow.findUniqueOrThrow({ where: { id: wf.workflowId } });
    expect(updatedWf.activeVersionId).toBe(v2Id);

    // Attempt to delete historical v1 directly in PostgreSQL; must fail specifically
    // on the workflow_runs foreign key constraint.
    let pgError: unknown;
    try {
      await prisma.$executeRaw`DELETE FROM "workflow_versions" WHERE "id" = ${wf.versionId}::uuid`;
    } catch (err) {
      pgError = err;
    }

    expect(pgError).toBeDefined();
    const errorMessage = pgError instanceof Error ? pgError.message : String(pgError);
    expect(errorMessage).toContain('fk_workflow_runs_ws_wf_version');
    expect(errorMessage).not.toContain('active_version_id');
  });
});
