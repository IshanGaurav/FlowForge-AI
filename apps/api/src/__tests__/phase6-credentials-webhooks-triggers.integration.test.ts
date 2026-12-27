import 'reflect-metadata';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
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
  if (!match) throw new Error('Missing ff_session cookie');
  return match.split(';', 1)[0]!;
}

function signGitHub(rawBody: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

describe('Phase 6 Credentials, Webhooks, Triggers, RBAC & Live-Write Gate (integration)', () => {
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
  ): Promise<{ workflowId: string; versionId: string }> {
    const wfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${session.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ name, draftDefinition })
      .expect(201);

    const pubRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${session.workspaceId}/workflows/${wfRes.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ expectedDraftRevision: wfRes.body.draftRevision })
      .expect(201);

    return { workflowId: wfRes.body.id, versionId: pubRes.body.version.id };
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    process.env.CONNECTOR_FIXTURE_MODE_ENABLED = 'true';
    process.env.CONNECTOR_LIVE_WRITES_ENABLED = 'false';
    if (!process.env.CREDENTIAL_ENCRYPTION_KEYS) {
      process.env.CREDENTIAL_ENCRYPTION_KEY_VERSION = 'v1';
      process.env.CREDENTIAL_ENCRYPTION_KEYS = `v1:${randomBytes(32).toString('base64')}`;
    }

    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: '200',
      AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: '200',
      CONNECTOR_FIXTURE_MODE_ENABLED: 'true',
      CONNECTOR_LIVE_WRITES_ENABLED: 'false',
    });
    const logger = createLogger({ service: 'phase6-api-it', level: 'silent' });
    prisma = createPrismaClient(config.databaseUrl);
    redis = new Redis(config.valkeyUrl, { maxRetriesPerRequest: 1 });

    app = await NestFactory.create(AppModule.forRoot(config), {
      logger: false,
      rawBody: true,
    });
    configureApiApp(app, config, logger);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (workspaceIds.length > 0) {
      await prisma.workflowRun.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.trigger.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.webhookDelivery.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.workflow.updateMany({
        where: { workspaceId: { in: workspaceIds } },
        data: { activeVersionId: null },
      });
      await prisma.workflow.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.credential.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    const keys = await redis.keys('ff:rl:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    const qKeys = await redis.keys('ff:quota:*');
    if (qKeys.length > 0) {
      await redis.del(...qKeys);
    }
    redis?.disconnect();
    await prisma?.$disconnect();
  });

  it('enforces write-only encrypted credential vault, RBAC, rotation, test, and revocation', async () => {
    const owner = await registerUser('p6-cred-owner');
    const editor = await registerUser('p6-cred-editor');
    const otherOwner = await registerUser('p6-cred-other');

    // Add editor to owner's workspace
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ email: editor.email, role: 'EDITOR' })
      .expect(201);

    const secretToken = `flowforge-fixture-token-${randomUUID().replace(/-/g, '')}`;

    // EDITOR cannot create or list full credentials
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', editor.cookie)
      .set('X-CSRF-Token', editor.csrfToken)
      .send({
        type: 'GITHUB_TOKEN',
        label: 'Unauthorized Token',
        isFixture: true,
        secret: { token: secretToken },
      })
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Cookie', editor.cookie)
      .expect(403);

    // OWNER creates fixture credential
    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'GITHUB_TOKEN',
        label: 'Fixture GitHub Token',
        isFixture: true,
        metadata: { allowedRepos: ['acme/demo'] },
        secret: { token: secretToken },
      })
      .expect(201);

    const credId = createRes.body.id as string;
    const rawCreateBody = JSON.stringify(createRes.body);
    expect(rawCreateBody).not.toContain(secretToken);
    expect(rawCreateBody).not.toContain('ciphertext');
    expect(rawCreateBody).not.toContain('authTag');
    expect(rawCreateBody).not.toContain('nonce');

    // Stored DB envelope must NOT contain plaintext secret
    const dbCred = await prisma.credential.findUniqueOrThrow({ where: { id: credId } });
    expect(Buffer.from(dbCred.ciphertext).toString('utf8')).not.toContain(secretToken);
    expect(Buffer.from(dbCred.nonce).length).toBe(12);
    expect(Buffer.from(dbCred.authTag).length).toBe(16);

    // EDITOR can read safe /references projection only
    const refsRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/credentials/references`)
      .set('Cookie', editor.cookie)
      .expect(200);
    expect(refsRes.body.references).toHaveLength(1);
    expect(refsRes.body.references[0].id).toBe(credId);
    expect(JSON.stringify(refsRes.body)).not.toContain(secretToken);

    // Cross-tenant OWNER cannot see or revoke
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${otherOwner.workspaceId}/credentials/${credId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', otherOwner.cookie)
      .set('X-CSRF-Token', otherOwner.csrfToken)
      .expect(404);

    // Test fixture credential
    const testRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials/${credId}/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    expect(testRes.body.ok).toBe(true);
    expect(testRes.body.mode).toBe('fixture');
    expect(testRes.body.status).toBe('connected');

    // Rotate secret
    const rotatedSecret = `flowforge-rotated-token-${randomUUID().replace(/-/g, '')}`;
    const rotRes = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/credentials/${credId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ secret: { token: rotatedSecret } })
      .expect(200);
    expect(JSON.stringify(rotRes.body)).not.toContain(rotatedSecret);

    // Revoke credential
    const revRes = await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${owner.workspaceId}/credentials/${credId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    expect(revRes.body.revokedAt).toBeTruthy();

    // Templates endpoint returns starter templates
    const tplRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/templates`)
      .set('Cookie', editor.cookie)
      .expect(200);
    expect(tplRes.body.templates.length).toBeGreaterThanOrEqual(2);
  });

  it('enforces live-write approval gate and blocks revoked credentials at run creation', async () => {
    const owner = await registerUser('p6-gate-owner');

    const liveCredRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'GITHUB_TOKEN',
        label: 'Live GH Token',
        isFixture: false,
        metadata: { allowedRepos: ['acme/demo'] },
        secret: { token: 'flowforge-test-live-gate-placeholder' },
      })
      .expect(201);
    const liveCredId = liveCredRes.body.id as string;

    const writeDef = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'comment',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme',
            repo: 'demo',
            issueNumber: 1,
            commentBody: 'Hello',
            credentialRef: liveCredId,
          },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'comment', port: 'default' },
        { from: 'comment', to: 'end', port: 'default' },
      ],
    };

    const { workflowId } = await createAndPublishWorkflow(owner, 'Live Write Gate WF', writeDef);

    const runRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: {} })
      .expect(422);
    expect(JSON.stringify(runRes.body)).toContain('LIVE_WRITE_APPROVAL_REQUIRED');

    // Revoke live credential and confirm read-only workflow is blocked too
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${owner.workspaceId}/credentials/${liveCredId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);

    const readDef = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'read',
          type: 'githubRead',
          config: {
            operation: 'listIssues',
            owner: 'acme',
            repo: 'demo',
            credentialRef: liveCredId,
          },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'read', port: 'default' },
        { from: 'read', to: 'end', port: 'default' },
      ],
    };
    const { workflowId: readWfId } = await createAndPublishWorkflow(
      owner,
      'Revoked Cred WF',
      readDef,
    );

    const revokedRunRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${readWfId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: {} })
      .expect(422);
    expect(JSON.stringify(revokedRunRes.body)).toContain('revoked');
  });

  it('verifies GitHub webhook HMAC raw body, dedupe, digest conflict, size cap, and multi-target fan-out', async () => {
    const owner = await registerUser('p6-wh-owner');
    const webhookSecret = `flowforge-test-webhook-secret-${randomBytes(16).toString('hex')}`;

    const whCredRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'GITHUB_WEBHOOK_SECRET',
        label: 'GitHub Repo Hook',
        isFixture: true,
        metadata: { allowedRepos: ['acme/platform'] },
        secret: { secret: webhookSecret },
      })
      .expect(201);
    const connectionId = whCredRes.body.id as string;

    const hookDef = {
      schemaVersion: 1,
      nodes: [
        {
          id: 'wh',
          type: 'webhookTrigger',
          config: { source: 'github', credentialRef: connectionId },
        },
        { id: 'tx', type: 'transform', config: { fields: { repo: '$input.repository' } } },
        { id: 'end', type: 'output', config: { label: 'triaged' } },
      ],
      edges: [
        { from: 'wh', to: 'tx', port: 'default' },
        { from: 'tx', to: 'end', port: 'default' },
      ],
    };

    const wf1 = await createAndPublishWorkflow(owner, 'Hook Fanout 1', hookDef);
    const wf2 = await createAndPublishWorkflow(owner, 'Hook Fanout 2', hookDef);

    for (const wf of [wf1, wf2]) {
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/triggers`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({
          type: 'WEBHOOK',
          name: `GH Issues Trigger ${wf.workflowId.slice(0, 4)}`,
          workflowVersionId: wf.versionId,
          credentialId: connectionId,
          config: { source: 'github', events: ['issues'], repository: 'acme/platform' },
        })
        .expect(201);
    }

    const payload = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme/platform' },
      issue: {
        number: 42,
        title: 'Outbox claim race',
        state: 'open',
        labels: [{ name: 'critical' }],
      },
      sender: { login: 'octocat' },
    });
    const deliveryId = `deliv-${randomUUID().slice(0, 12)}`;

    // Invalid signature -> 401
    await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-Hub-Signature-256', signGitHub(payload, 'wrong-secret'))
      .send(payload)
      .expect(401);

    // Valid signed webhook fans out to 2 matching triggers
    const okRes = await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-Hub-Signature-256', signGitHub(payload, webhookSecret))
      .send(payload)
      .expect(202);
    expect(okRes.body.status).toBe('accepted');
    expect(okRes.body.matchedTriggerCount).toBe(2);
    expect(okRes.body.runIds).toHaveLength(2);

    // Duplicate delivery with identical payload -> 200 duplicate, no extra runs
    const dupRes = await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-Hub-Signature-256', signGitHub(payload, webhookSecret))
      .send(payload)
      .expect(200);
    expect(dupRes.body.status).toBe('duplicate');
    expect(dupRes.body.runIds).toHaveLength(0);

    // Duplicate delivery ID with DIFFERENT payload -> 409 conflict
    const tampered = JSON.stringify({
      action: 'closed',
      repository: { full_name: 'acme/platform' },
      issue: { number: 42, title: 'Tampered', state: 'closed', labels: [] },
    });
    await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-Hub-Signature-256', signGitHub(tampered, webhookSecret))
      .send(tampered)
      .expect(409);

    // Unauthorized repository -> 403
    const otherRepoPayload = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'evil/other' },
      issue: { number: 1, title: 'Nope', state: 'open', labels: [] },
    });
    await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', `deliv-${randomUUID().slice(0, 8)}`)
      .set('X-Hub-Signature-256', signGitHub(otherRepoPayload, webhookSecret))
      .send(otherRepoPayload)
      .expect(403);

    // Oversized body (>256 KiB) -> 413
    const bigPayload = JSON.stringify({ pad: 'a'.repeat(270_000) });
    await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', `big-${randomUUID().slice(0, 8)}`)
      .set('X-Hub-Signature-256', signGitHub(bigPayload, webhookSecret))
      .send(bigPayload)
      .expect(413);
  });

  it('enforces missing repo/installationId checks, concurrent duplicate webhook dedupe, trigger pinning/rebind, key rotation metadata, and manual read-only reconcile', async () => {
    const owner = await registerUser('p6-acc-owner');
    const webhookSecret = `flowforge-test-webhook-secret-${randomBytes(16).toString('hex')}`;

    const connRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'GITHUB_WEBHOOK_SECRET',
        label: 'Scoped Install Hook',
        isFixture: true,
        metadata: { allowedRepos: ['acme/secure'], installationId: '987654' },
        secret: { secret: webhookSecret },
      })
      .expect(201);
    const connectionId = connRes.body.id as string;

    // Re-encrypt under active key preserves metadata and generates a fresh nonce.
    const beforeCred = await prisma.credential.findUniqueOrThrow({ where: { id: connectionId } });
    const reEncRes = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/credentials/${connectionId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ reEncryptWithActiveKey: true })
      .expect(200);
    const afterCred = await prisma.credential.findUniqueOrThrow({ where: { id: connectionId } });
    expect(reEncRes.body.metadata).toEqual({
      allowedRepos: ['acme/secure'],
      installationId: '987654',
    });
    expect(Buffer.from(beforeCred.nonce).equals(Buffer.from(afterCred.nonce))).toBe(false);

    // Missing repository -> 403
    const missingRepo = JSON.stringify({ action: 'opened', installation: { id: 987654 } });
    await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', `miss-repo-${randomUUID().slice(0, 8)}`)
      .set('X-Hub-Signature-256', signGitHub(missingRepo, webhookSecret))
      .send(missingRepo)
      .expect(403);

    // Missing installationId -> 403
    const missingInst = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme/secure' },
      issue: { number: 1, title: 'No install id', state: 'open' },
    });
    await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', `miss-inst-${randomUUID().slice(0, 8)}`)
      .set('X-Hub-Signature-256', signGitHub(missingInst, webhookSecret))
      .send(missingInst)
      .expect(403);

    const def = {
      schemaVersion: 1,
      nodes: [
        {
          id: 'wh',
          type: 'webhookTrigger',
          config: { source: 'github', credentialRef: connectionId },
        },
        { id: 'end', type: 'output', config: { label: 'done' } },
      ],
      edges: [{ from: 'wh', to: 'end', port: 'default' }],
    };
    const wf1 = await createAndPublishWorkflow(owner, 'Pinned Hook WF', def);
    const otherWf = await createAndPublishWorkflow(owner, 'Other Hook WF', def);

    const trigRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf1.workflowId}/triggers`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'WEBHOOK',
        name: 'Pinned v1 Trigger',
        workflowVersionId: wf1.versionId,
        credentialId: connectionId,
        config: {
          source: 'github',
          events: ['issues'],
          repository: 'acme/secure',
          installationId: '987654',
        },
      })
      .expect(201);
    const triggerId = trigRes.body.id as string;

    // Cross-workflow version binding rejected
    await request(app.getHttpServer())
      .patch(
        `/api/v1/workspaces/${owner.workspaceId}/workflows/${wf1.workflowId}/triggers/${triggerId}`,
      )
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ workflowVersionId: otherWf.versionId })
      .expect(422);

    // Publish v2 of wf1 -> trigger stays pinned to v1 until explicitly rebound
    const wf1Get = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf1.workflowId}`)
      .set('Cookie', owner.cookie)
      .expect(200);
    const wf1Patch = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf1.workflowId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: wf1Get.body.draftRevision, description: 'v2 description' })
      .expect(200);
    const pubV2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf1.workflowId}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: wf1Patch.body.draftRevision })
      .expect(201);
    const v2Id = pubV2.body.version.id as string;

    const listBefore = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf1.workflowId}/triggers`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(listBefore.body.triggers[0].workflowVersionId).toBe(wf1.versionId);

    // Explicit rebind to v2 succeeds
    const rebindRes = await request(app.getHttpServer())
      .patch(
        `/api/v1/workspaces/${owner.workspaceId}/workflows/${wf1.workflowId}/triggers/${triggerId}`,
      )
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ workflowVersionId: v2Id })
      .expect(200);
    expect(rebindRes.body.workflowVersionId).toBe(v2Id);

    // Concurrent duplicate deliveries create strictly 1 run
    const validPayload = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme/secure' },
      installation: { id: 987654 },
      issue: { number: 99, title: 'Race delivery', state: 'open' },
    });
    const raceDelivId = `race-${randomUUID().slice(0, 12)}`;
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/webhooks/github/${connectionId}`)
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'issues')
        .set('X-GitHub-Delivery', raceDelivId)
        .set('X-Hub-Signature-256', signGitHub(validPayload, webhookSecret))
        .send(validPayload),
      request(app.getHttpServer())
        .post(`/api/v1/webhooks/github/${connectionId}`)
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'issues')
        .set('X-GitHub-Delivery', raceDelivId)
        .set('X-Hub-Signature-256', signGitHub(validPayload, webhookSecret))
        .send(validPayload),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 202]);

    const raceRuns = await prisma.workflowRun.findMany({
      where: { workspaceId: owner.workspaceId, triggerId },
    });
    expect(raceRuns).toHaveLength(1);
    expect(raceRuns[0]!.workflowVersionId).toBe(v2Id);

    // Manual read-only reconciliation endpoint updates log & count without mutating terminal NEEDS_REVIEW run
    const runId = raceRuns[0]!.id;
    const nodeRun = await prisma.nodeRun.findFirstOrThrow({ where: { runId } });
    const eff = await prisma.effect.create({
      data: {
        workspaceId: owner.workspaceId,
        runId,
        nodeRunId: nodeRun.id,
        logicalEffectKey: `eff_manual_recon_${randomUUID().slice(0, 8)}`,
        connectorKind: 'slack',
        action: 'slack:notify',
        transportMode: 'fixture',
        requestDigest: 'a'.repeat(64),
        status: 'NEEDS_REVIEW',
      },
    });
    const recRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/effects/${eff.id}/reconcile`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    expect(recRes.body.effect.reconciliationCount).toBe(1);
    expect(recRes.body.effect.reconciliationLog).toHaveLength(1);
    expect(recRes.body.effect.status).toBe('NEEDS_REVIEW');
  });
});
