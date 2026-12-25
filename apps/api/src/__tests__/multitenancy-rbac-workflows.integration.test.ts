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

describe('Multi-Tenancy, RBAC, Workflows, Publishing & Audit (integration)', () => {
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
      .send({ email, password: 'StrongTestPassword!2026', workspaceName: `${prefix} Workspace` })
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
    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: '100',
      AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: '100',
    });

    prisma = createPrismaClient(config.databaseUrl);
    redis = new Redis(config.valkeyUrl);

    app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
    configureApiApp(app, config, createLogger({ service: 'mt-rbac-it', level: 'silent' }));
    await app.init();
  });

  afterAll(async () => {
    if (workspaceIds.length > 0) {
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
    redis.disconnect();
    await prisma.$disconnect();
    await app.close();
  });

  it('enforces tenant isolation, RBAC matrix, revocation, and concurrent owner-mutation safety', async () => {
    const ownerA = await registerUser('owner-a');
    const ownerB = await registerUser('owner-b');
    const editor = await registerUser('editor');
    const approver = await registerUser('approver');
    const viewer = await registerUser('viewer');
    const bystander = await registerUser('bystander');

    // Non-member cannot read Owner A's workspace or workflows
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}`)
      .set('Cookie', ownerB.cookie)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}/workflows`)
      .set('Cookie', ownerB.cookie)
      .expect(403);

    // Owner A adds EDITOR, APPROVER, VIEWER
    for (const [session, role] of [
      [editor, 'EDITOR'],
      [approver, 'APPROVER'],
      [viewer, 'VIEWER'],
    ] as const) {
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${ownerA.workspaceId}/members`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', ownerA.cookie)
        .set('X-CSRF-Token', ownerA.csrfToken)
        .send({ email: session.email, role })
        .expect(201);
    }

    // EDITOR cannot manage members
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}/members`)
      .set('Cookie', editor.cookie)
      .expect(403);

    // VIEWER cannot create workflows
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${ownerA.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', viewer.cookie)
      .set('X-CSRF-Token', viewer.csrfToken)
      .send({ name: 'Viewer Illegal WF' })
      .expect(403);

    // APPROVER cannot create/edit workflows
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${ownerA.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ name: 'Approver Illegal WF' })
      .expect(403);

    // Revoke EDITOR and verify subsequent workspace actions are rejected (403)
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${ownerA.workspaceId}/members/${editor.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', ownerA.cookie)
      .set('X-CSRF-Token', ownerA.csrfToken)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${ownerA.workspaceId}`)
      .set('Cookie', editor.cookie)
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${ownerA.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', editor.cookie)
      .set('X-CSRF-Token', editor.csrfToken)
      .send({ name: 'Revoked Editor WF' })
      .expect(403);

    // Last-owner removal denied
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${ownerA.workspaceId}/members/${ownerA.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', ownerA.cookie)
      .set('X-CSRF-Token', ownerA.csrfToken)
      .expect(409);

    // Add second owner, then race concurrent removals — never zero owners
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${ownerA.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', ownerA.cookie)
      .set('X-CSRF-Token', ownerA.csrfToken)
      .send({ email: ownerB.email, role: 'OWNER' })
      .expect(201);

    const [rm1, rm2] = await Promise.all([
      request(app.getHttpServer())
        .delete(`/api/v1/workspaces/${ownerA.workspaceId}/members/${ownerA.userId}`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', ownerB.cookie)
        .set('X-CSRF-Token', ownerB.csrfToken),
      request(app.getHttpServer())
        .delete(`/api/v1/workspaces/${ownerA.workspaceId}/members/${ownerB.userId}`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', ownerA.cookie)
        .set('X-CSRF-Token', ownerA.csrfToken),
    ]);

    const statuses = [rm1.status, rm2.status].sort((a, b) => a - b);
    expect(statuses[0]).toBe(200);
    expect([403, 409]).toContain(statuses[1]);

    const remainingOwners = await prisma.membership.count({
      where: { workspaceId: ownerA.workspaceId, role: 'OWNER' },
    });
    expect(remainingOwners).toBe(1);

    // Ensure the removed owner cannot perform privileged mutations anymore (rechecked inside tx)
    const removedOwner = rm1.status === 200 ? ownerA : ownerB;
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${ownerA.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', removedOwner.cookie)
      .set('X-CSRF-Token', removedOwner.csrfToken)
      .send({ email: bystander.email, role: 'VIEWER' })
      .expect(403);
  });

  it('enforces 3-column active_version_id integrity, immutable history across publishes/archive, concurrency, and audit logs', async () => {
    const owner = await registerUser('wf-owner');
    const outsider = await registerUser('wf-outsider');

    // Create two workflows in same workspace (activeVersionId starts null) and one in another workspace
    const wf1Res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'Triage Pipeline', description: 'Initial draft' })
      .expect(201);

    const wf2Res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'Second Workflow' })
      .expect(201);

    const wfOtherRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${outsider.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', outsider.cookie)
      .set('X-CSRF-Token', outsider.csrfToken)
      .send({ name: 'Outsider Workflow' })
      .expect(201);

    const workflowId = wf1Res.body.id as string;
    const workflow2Id = wf2Res.body.id as string;
    const otherWorkflowId = wfOtherRes.body.id as string;
    expect(wf1Res.body.draftRevision).toBe(1);
    expect(wf1Res.body.activeVersionId).toBeNull();

    // Cross-tenant read & modify denied
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}`)
      .set('Cookie', outsider.cookie)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${outsider.workspaceId}/workflows/${workflowId}`)
      .set('Cookie', outsider.cookie)
      .expect(404);

    // Update valid draft rev 1 -> 2
    const updateRes = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1, name: 'Triage Pipeline v2' })
      .expect(200);
    expect(updateRes.body.draftRevision).toBe(2);

    // Stale draft revision rejected with 409
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1, name: 'Stale Overwrite' })
      .expect(409);

    // Invalid cyclic draft rejected on publish (422)
    const badSave = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        expectedDraftRevision: 2,
        draftDefinition: {
          schemaVersion: 1,
          nodes: [
            { id: 'start', type: 'manualTrigger', config: {} },
            { id: 'a', type: 'transform', config: { fields: {} } },
            { id: 'b', type: 'transform', config: { fields: {} } },
          ],
          edges: [
            { from: 'start', to: 'a', port: 'default' },
            { from: 'a', to: 'b', port: 'default' },
            { from: 'b', to: 'a', port: 'default' },
          ],
        },
      })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: badSave.body.draftRevision })
      .expect(422);

    // Valid graph rev 3 -> 4, publish v1
    const v1Def = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [{ from: 'start', to: 'end', port: 'default' }],
    };

    const validSave = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: badSave.body.draftRevision, draftDefinition: v1Def })
      .expect(200);

    // Concurrent publish safety yields monotonic versions 1 and 2
    const [pub1, pub2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}/publish`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({ expectedDraftRevision: validSave.body.draftRevision }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}/publish`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({ expectedDraftRevision: validSave.body.draftRevision }),
    ]);

    expect(pub1.status).toBe(201);
    expect(pub2.status).toBe(201);
    const v1Id = pub1.body.version.version === 1 ? pub1.body.version.id : pub2.body.version.id;
    const v1Digest =
      pub1.body.version.version === 1 ? pub1.body.version.digest : pub2.body.version.digest;

    // 3-column FK: Workflow 2 in SAME workspace CANNOT reference Workflow 1's version!
    await expect(
      prisma.$executeRaw`
        UPDATE "workflows"
        SET "active_version_id" = ${v1Id}::uuid
        WHERE "id" = ${workflow2Id}::uuid
      `,
    ).rejects.toThrow(/foreign key constraint|23503/i);

    // 3-column FK: Outsider workflow in ANOTHER workspace CANNOT reference Workflow 1's version!
    await expect(
      prisma.$executeRaw`
        UPDATE "workflows"
        SET "active_version_id" = ${v1Id}::uuid
        WHERE "id" = ${otherWorkflowId}::uuid
      `,
    ).rejects.toThrow(/foreign key constraint|23503/i);

    // DB trigger enforces immutability on workflow_versions
    await expect(
      prisma.workflowVersion.update({
        where: { id: v1Id },
        data: { digest: '0'.repeat(64) },
      }),
    ).rejects.toThrow(/immutable/i);

    // Edit draft & publish v3, then archive -> v1 definition & digest remain intact!
    const v3Save = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        expectedDraftRevision: validSave.body.draftRevision,
        draftDefinition: {
          schemaVersion: 1,
          nodes: [
            { id: 'start', type: 'manualTrigger', config: { description: 'updated' } },
            { id: 'end', type: 'output', config: {} },
          ],
          edges: [{ from: 'start', to: 'end', port: 'default' }],
        },
      })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: v3Save.body.draftRevision })
      .expect(201);

    const dupRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}/duplicate`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(201);
    expect(dupRes.body.id).not.toBe(workflowId);

    const archRes = await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    expect(archRes.body.archivedAt).not.toBeNull();

    // Version history remains readable and v1 digest/definition are unchanged after v3 + archive
    const versionsRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}/versions`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(versionsRes.body.versions).toHaveLength(3);
    const preservedV1 = versionsRes.body.versions.find((v: { version: number }) => v.version === 1);
    expect(preservedV1.digest).toBe(v1Digest);
    expect(preservedV1.definition).toEqual(v1Def);

    // Audit events persisted
    const auditActions = await prisma.auditEvent.findMany({
      where: { workspaceId: owner.workspaceId },
      select: { action: true },
    });
    const actionSet = new Set(auditActions.map((a) => a.action));
    expect(actionSet.has('workspace.created')).toBe(true);
    expect(actionSet.has('workflow.created')).toBe(true);
    expect(actionSet.has('workflow.published')).toBe(true);
    expect(actionSet.has('workflow.duplicated')).toBe(true);
    expect(actionSet.has('workflow.archived')).toBe(true);
  });
});
