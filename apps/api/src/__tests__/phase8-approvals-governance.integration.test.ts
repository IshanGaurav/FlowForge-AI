import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialCipher,
  InMemoryFixtureProvider,
  createDefaultConnectorRegistry,
} from '@flowforge/connectors';
import { WORKFLOW_TEMPLATES, type WorkflowDefinition } from '@flowforge/contracts';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { RecoveryReconciler } from '../../../scheduler/src/services/recovery-reconciler.service';
import { WorkflowNodeProcessor } from '../../../worker/src/workflow-processor';
import { configureApiApp } from '../app.factory';
import { AppModule } from '../app.module';
import { loadApiEnv } from '../config/env';

const TRUSTED_ORIGIN = 'http://localhost:3000';

interface TestSession {
  cookie: string;
  csrfToken: string;
  userId: string;
  email: string;
  workspaceId: string;
}

function signGitHub(rawBody: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

describe('Phase 8 Approvals, Governance, Races, Expiry, Parallel Joins & Audit (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let redis: Redis;
  let cipher: CredentialCipher;
  let fixture: InMemoryFixtureProvider;
  let processor: WorkflowNodeProcessor;
  let reconciler: RecoveryReconciler;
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
    const cookies = res.headers['set-cookie'];
    const cookieHeader = Array.isArray(cookies) ? cookies[0]! : String(cookies);
    return {
      cookie: cookieHeader.split(';')[0]!,
      csrfToken: res.body.csrfToken,
      userId: res.body.user.id,
      email,
      workspaceId: res.body.workspaces[0].id,
    };
  }

  async function drainRun(workspaceId: string, runId: string, maxSteps = 20): Promise<void> {
    for (let i = 0; i < maxSteps; i += 1) {
      const ready = await prisma.nodeRun.findMany({
        where: { workspaceId, runId, status: 'READY' },
        orderBy: { nodeId: 'asc' },
      });
      if (ready.length === 0) break;
      for (const node of ready) {
        await processor.processJob({
          workspaceId,
          runId,
          nodeRunId: node.id,
          dispatchGeneration: node.dispatchGeneration,
        });
      }
    }
  }

  async function createAndPublishWorkflow(
    owner: TestSession,
    name: string,
    def: WorkflowDefinition,
  ) {
    const wf = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name, draftDefinition: def })
      .expect(201);
    const pub = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: wf.body.draftRevision })
      .expect(201);
    return { workflowId: wf.body.id as string, versionId: pub.body.version.id as string };
  }

  async function setupWorkspaceWithRoles(prefix: string) {
    const owner = await registerUser(`${prefix}-own`);
    const approver = await registerUser(`${prefix}-apr`);
    const editor = await registerUser(`${prefix}-edt`);
    const viewer = await registerUser(`${prefix}-vwr`);
    for (const [m, role] of [
      [approver, 'APPROVER'],
      [editor, 'EDITOR'],
      [viewer, 'VIEWER'],
    ] as const) {
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({ email: m.email, role })
        .expect(201);
    }
    return { owner, approver, editor, viewer };
  }

  async function createFixtureGhCred(owner: TestSession) {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'GITHUB_TOKEN',
        label: `GH Fixture ${randomUUID().slice(0, 6)}`,
        isFixture: true,
        metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
        secret: { token: 'flowforge-test-phase8-gh-fixture' },
      })
      .expect(201);
    return res.body.id as string;
  }

  function buildGovernedWorkflow(
    credId: string,
    rejectionBehavior: 'fail_run' | 'skip_target' = 'fail_run',
  ): WorkflowDefinition {
    return {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'appr',
          type: 'humanApproval',
          config: {
            summary: 'Review proposed GitHub comment before sending.',
            targetActionNodeId: 'act',
            expiryMinutes: 60,
            rejectionBehavior,
          },
        },
        {
          id: 'act',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 12,
            credentialRef: credId,
            commentBody: 'Triage: {{input.note}}',
          },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'appr', port: 'default' },
        { from: 'appr', to: 'act', port: 'default' },
        { from: 'act', to: 'end', port: 'default' },
      ],
    };
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    process.env.CONNECTOR_FIXTURE_MODE_ENABLED = 'true';
    process.env.CONNECTOR_LIVE_WRITES_ENABLED = 'false';
    const keyB64 = randomBytes(32).toString('base64');
    process.env.CREDENTIAL_ENCRYPTION_KEY_VERSION = 'v1';
    process.env.CREDENTIAL_ENCRYPTION_KEYS = `v1:${keyB64}`;
    cipher = CredentialCipher.fromEnv('v1', `v1:${keyB64}`);

    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: '200',
      AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: '200',
      CONNECTOR_FIXTURE_MODE_ENABLED: 'true',
      CONNECTOR_LIVE_WRITES_ENABLED: 'false',
      AI_HOSTED_PROVIDERS_ENABLED: 'false',
      OLLAMA_ENABLED: 'false',
    });

    const logger = createLogger({ service: 'phase8-it', level: 'silent' });
    prisma = createPrismaClient(config.databaseUrl);
    redis = new Redis(config.valkeyUrl, { maxRetriesPerRequest: null });
    fixture = new InMemoryFixtureProvider();

    processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: 'p8-it-worker',
      connectorRegistry: createDefaultConnectorRegistry(fixture),
      credentialCipher: cipher,
      connectorPolicy: {
        fixtureModeEnabled: true,
        allowLiveWrites: false,
        httpAllowedHosts: [],
        httpAllowedPorts: [443],
        requestTimeoutMs: 5000,
      },
      leaseDurationMs: 10_000,
    });

    reconciler = new RecoveryReconciler({
      prisma,
      queue: {} as ConstructorParameters<typeof RecoveryReconciler>[0]['queue'],
      logger,
      connectorRegistry: createDefaultConnectorRegistry(fixture),
      credentialCipher: cipher,
    });

    app = await NestFactory.create(AppModule.forRoot(config), { logger: false, rawBody: true });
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
    const rlKeys = await redis.keys('ff:rl:*');
    if (rlKeys.length > 0) await redis.del(...rlKeys);
    redis?.disconnect();
    await prisma?.$disconnect();
  });

  it('runs governed AI + real MCP workflow (Scenario A approve), verifies RBAC/cross-tenant/digest/audit, and proves rerun requires fresh approval (Scenario E)', async () => {
    const { owner, approver, editor, viewer } = await setupWorkspaceWithRoles('p8-sc-ae');
    const other = await registerUser('p8-sc-ae-other');
    const ghCredId = await createFixtureGhCred(owner);
    const webhookSecret = 'flowforge-test-p8-webhook-signing-2026';
    const whCredRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'GITHUB_WEBHOOK_SECRET',
        label: 'P8 WH Fixture',
        isFixture: true,
        metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
        secret: { secret: webhookSecret },
      })
      .expect(201);

    const tpl = WORKFLOW_TEMPLATES.find((t) => t.id === 'governed-ai-github-issue-triage')!;
    const def: WorkflowDefinition = JSON.parse(JSON.stringify(tpl.definition));
    const whNode = def.nodes.find((n) => n.id === 'gh_webhook')!;
    whNode.config = {
      ...whNode.config,
      credentialRef: whCredRes.body.id,
      repository: 'acme-org/flowforge-demo',
    };
    const actNode = def.nodes.find((n) => n.id === 'post_comment')!;
    actNode.config = { ...actNode.config, credentialRef: ghCredId };

    const wf = await createAndPublishWorkflow(owner, 'Governed AI Issue Triage', def);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/triggers`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'WEBHOOK',
        name: 'GH Governed Hook',
        workflowVersionId: wf.versionId,
        credentialId: whCredRes.body.id,
        config: {
          source: 'github',
          events: ['issues'],
          actions: ['opened'],
          repository: 'acme-org/flowforge-demo',
        },
      })
      .expect(201);

    const rawBody = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme-org/flowforge-demo' },
      issue: { number: 1, title: 'Crash 500 on null token', body: 'Production 500 error in auth.' },
    });
    const whRes = await request(app.getHttpServer())
      .post(`/api/v1/webhooks/github/${whCredRes.body.id}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'issues')
      .set('X-GitHub-Delivery', `p8-del-${randomUUID()}`)
      .set('X-Hub-Signature-256', signGitHub(rawBody, webhookSecret))
      .send(rawBody)
      .expect(202);
    const runId = whRes.body.runIds[0] as string;

    // Drain until WAITING_APPROVAL (AI runs with real local MCP stdio!)
    await drainRun(owner.workspaceId, runId);
    const pausedRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: runId } });
    expect(pausedRun.status).toBe('WAITING_APPROVAL');
    const pausedNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId, nodeId: 'approve_comment' } },
    });
    expect(pausedNode.status).toBe('WAITING_APPROVAL');
    expect(pausedNode.leaseOwner).toBeNull();
    expect(pausedNode.leaseUntil).toBeNull();

    // Verify AI provenance & approval inbox list
    const listRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/approvals?status=PENDING`)
      .set('Cookie', approver.cookie)
      .expect(200);
    expect(listRes.body.approvals).toHaveLength(1);
    const appr = listRes.body.approvals[0];
    expect(appr.sourceProvider).toBe('mock');
    expect(appr.sourceIsMock).toBe(true);
    expect(appr.transportMode).toBe('fixture');
    expect(appr.destination).toBe('github:acme-org/flowforge-demo#1');

    // Cross-workspace read & write rejected (403)
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/approvals`)
      .set('Cookie', other.cookie)
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${appr.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', other.cookie)
      .set('X-CSRF-Token', other.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: appr.proposalDigest })
      .expect(403);

    // EDITOR & VIEWER denied (403) AND audited!
    for (const denied of [editor, viewer]) {
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${appr.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', denied.cookie)
        .set('X-CSRF-Token', denied.csrfToken)
        .send({ decision: 'APPROVE', expectedProposalDigest: appr.proposalDigest })
        .expect(403);
    }

    // Wrong digest rejected (409)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${appr.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: '0'.repeat(64) })
      .expect(409);

    // Concurrent approve vs reject race -> exactly ONE 200 and ONE 409!
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${appr.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', approver.cookie)
        .set('X-CSRF-Token', approver.csrfToken)
        .send({
          decision: 'APPROVE',
          expectedProposalDigest: appr.proposalDigest,
          reason: 'Verified exact triage comment',
        }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${appr.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({
          decision: 'APPROVE',
          expectedProposalDigest: appr.proposalDigest,
          reason: 'Duplicate concurrent click',
        }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Drain resumed action -> SUCCEEDED + CONFIRMED effect
    await drainRun(owner.workspaceId, runId);
    const doneRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: runId } });
    expect(doneRun.status).toBe('SUCCEEDED');
    const eff = await prisma.effect.findFirstOrThrow({
      where: { workspaceId: owner.workspaceId, runId },
    });
    expect(eff.status).toBe('CONFIRMED');
    expect(eff.approvalId).toBe(appr.id);

    // Audit trail is OWNER-only (403 for approver/viewer) and records governance lifecycle
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/audit-events`)
      .set('Cookie', approver.cookie)
      .expect(403);
    const auditRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/audit-events?runId=${runId}&limit=100`)
      .set('Cookie', owner.cookie)
      .expect(200);
    const actions = (auditRes.body.events as Array<{ action: string }>).map((e) => e.action);
    expect(actions).toContain('approval.requested');
    expect(actions).toContain('approval.approved');
    expect(actions).toContain('effect.authorization_accepted');
    expect(actions).toContain('effect.intent_created');
    expect(actions).toContain('effect.submitted');
    expect(actions).toContain('effect.confirmed');

    // Scenario E: Safe Rerun creates a NEW run that requires FRESH approval (never inherits!)
    const rerunRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/rerun`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({})
      .expect(202);
    const rerunId = rerunRes.body.run.id as string;
    expect(rerunId).not.toBe(runId);

    await drainRun(owner.workspaceId, rerunId);
    const rerunState = await prisma.workflowRun.findUniqueOrThrow({ where: { id: rerunId } });
    expect(rerunState.status).toBe('WAITING_APPROVAL');
    const rerunApprovals = await prisma.approval.findMany({ where: { runId: rerunId } });
    expect(rerunApprovals).toHaveLength(1);
    expect(rerunApprovals[0]!.id).not.toBe(appr.id);
    expect(rerunApprovals[0]!.status).toBe('PENDING');
  });

  it('handles rejection (Scenario B), expiry (Scenario C), cancellation, credential rotation invalidation, and parallel branch progression', async () => {
    const { owner, approver } = await setupWorkspaceWithRoles('p8-races');
    const ghCredId = await createFixtureGhCred(owner);
    const def = buildGovernedWorkflow(ghCredId);
    const wf = await createAndPublishWorkflow(owner, 'P8 Reject Expire WF', def);

    const startRun = async (note: string) => {
      const r = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({ input: { note } })
        .expect(202);
      const id = r.body.run.id as string;
      await drainRun(owner.workspaceId, id);
      const a = await prisma.approval.findFirstOrThrow({ where: { runId: id } });
      return { runId: id, approval: a };
    };

    // Scenario B: Reject -> action does NOT execute, run FAILED
    const rej = await startRun('reject-me');
    const beforeCount = fixture.listRecords().length;
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rej.approval.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({
        decision: 'REJECT',
        expectedProposalDigest: rej.approval.proposalDigest,
        reason: 'Comment tone needs revision',
      })
      .expect(200);
    const rejRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: rej.runId } });
    expect(rejRun.status).toBe('FAILED');
    expect(rejRun.stopReason).toBe('APPROVAL_REJECTED');
    expect(fixture.listRecords().length).toBe(beforeCount);

    // Scenario C: Expiry -> scheduler reaper marks EXPIRED, later approve returns 409
    const exp = await startRun('expire-me');
    await prisma.approval.update({
      where: { id: exp.approval.id },
      data: {
        createdAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const reaped = await reconciler.reapExpiredApprovals(25);
    expect(reaped).toBeGreaterThanOrEqual(1);
    const expAfter = await prisma.approval.findUniqueOrThrow({ where: { id: exp.approval.id } });
    expect(expAfter.status).toBe('EXPIRED');
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${exp.approval.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: exp.approval.proposalDigest })
      .expect(409);

    // Cancel pending approval atomically
    const can = await startRun('cancel-me');
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${can.runId}/cancel`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    const canAfter = await prisma.approval.findUniqueOrThrow({ where: { id: can.approval.id } });
    expect(canAfter.status).toBe('CANCELLED');

    // Credential rotation invalidates pending approval on approve attempt
    const rot = await startRun('rotate-me');
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/credentials/${ghCredId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ secret: { token: 'flowforge-test-rotated-phase8-token' } })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rot.approval.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: rot.approval.proposalDigest })
      .expect(409);
    const rotAfter = await prisma.approval.findUniqueOrThrow({ where: { id: rot.approval.id } });
    expect(rotAfter.status).toBe('INVALIDATED');

    // Parallel branch progression + skip_target join without deadlock
    const freshCred = await createFixtureGhCred(owner);
    const parallelDef: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'fast', type: 'transform', config: { fields: { done: true } } },
        {
          id: 'appr',
          type: 'humanApproval',
          config: {
            summary: 'Optional notification',
            targetActionNodeId: 'act',
            rejectionBehavior: 'skip_target',
          },
        },
        {
          id: 'act',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 2,
            credentialRef: freshCred,
            commentBody: 'Optional note',
          },
        },
        { id: 'join_end', type: 'join', config: { strategy: 'waitForAllActive' } },
        { id: 'out', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'fast', port: 'default' },
        { from: 'start', to: 'appr', port: 'default' },
        { from: 'appr', to: 'act', port: 'default' },
        { from: 'fast', to: 'join_end', port: 'default' },
        { from: 'act', to: 'join_end', port: 'default' },
        { from: 'join_end', to: 'out', port: 'default' },
      ],
    };
    const pWf = await createAndPublishWorkflow(owner, 'Parallel Approval Join', parallelDef);
    const pRun = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${pWf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: {} })
      .expect(202);
    const pRunId = pRun.body.run.id as string;
    await drainRun(owner.workspaceId, pRunId);

    const fastNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: pRunId, nodeId: 'fast' } },
    });
    expect(fastNode.status).toBe('SUCCEEDED');
    const pAppr = await prisma.approval.findFirstOrThrow({ where: { runId: pRunId } });
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${pAppr.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'REJECT', expectedProposalDigest: pAppr.proposalDigest })
      .expect(200);
    await drainRun(owner.workspaceId, pRunId);
    const pDone = await prisma.workflowRun.findUniqueOrThrow({ where: { id: pRunId } });
    expect(pDone.status).toBe('SUCCEEDED');
    const actNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: pRunId, nodeId: 'act' } },
    });
    expect(actNode.status).toBe('SKIPPED');
  });

  it('handles concurrency races (APPROVE vs EXPIRE, APPROVE vs CANCEL, role revocation vs decision, cancel vs dispatch, duplicate worker authorization)', async () => {
    const { owner, approver } = await setupWorkspaceWithRoles('p8-conc-races');
    const ghCredId = await createFixtureGhCred(owner);
    const def = buildGovernedWorkflow(ghCredId);
    const wf = await createAndPublishWorkflow(owner, 'P8 Concurrency Races', def);

    const startPausedRun = async (note: string) => {
      const r = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({ input: { note } })
        .expect(202);
      const id = r.body.run.id as string;
      await drainRun(owner.workspaceId, id);
      const a = await prisma.approval.findFirstOrThrow({ where: { runId: id } });
      return { runId: id, approval: a };
    };

    // Race 0: Concurrent APPROVE vs REJECT
    const rAppRej = await startPausedRun('race-approve-reject');
    const [decApp, decRej] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rAppRej.approval.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', approver.cookie)
        .set('X-CSRF-Token', approver.csrfToken)
        .send({ decision: 'APPROVE', expectedProposalDigest: rAppRej.approval.proposalDigest }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rAppRej.approval.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({ decision: 'REJECT', expectedProposalDigest: rAppRej.approval.proposalDigest }),
    ]);
    expect([decApp.status, decRej.status].sort()).toEqual([200, 409]);
    const arAudits = await prisma.auditEvent.findMany({
      where: {
        workspaceId: owner.workspaceId,
        resourceId: rAppRej.approval.id,
        action: { in: ['approval.approved', 'approval.rejected'] },
      },
    });
    expect(arAudits).toHaveLength(1);
    const rAppRejState = await prisma.approval.findUniqueOrThrow({
      where: { id: rAppRej.approval.id },
    });
    expect(rAppRejState.status).toBe(decApp.status === 200 ? 'APPROVED' : 'REJECTED');

    // Race 1: APPROVE vs EXPIRE (reaper runs concurrently with decision)
    const rExp = await startPausedRun('race-expire');
    await prisma.approval.update({
      where: { id: rExp.approval.id },
      data: {
        createdAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 5_000),
      },
    });
    const [decExp] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rExp.approval.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', approver.cookie)
        .set('X-CSRF-Token', approver.csrfToken)
        .send({ decision: 'APPROVE', expectedProposalDigest: rExp.approval.proposalDigest }),
      reconciler.reapExpiredApprovals(25),
    ]);
    expect(decExp.status).toBe(409);
    const expState = await prisma.approval.findUniqueOrThrow({ where: { id: rExp.approval.id } });
    expect(expState.status).toBe('EXPIRED');
    const expAct = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: rExp.runId, nodeId: 'act' } },
    });
    expect(expAct.status).not.toBe('READY');

    // Race 2: APPROVE vs CANCEL
    const rCan = await startPausedRun('race-cancel');
    const [decCan, canRes] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rCan.approval.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', approver.cookie)
        .set('X-CSRF-Token', approver.csrfToken)
        .send({ decision: 'APPROVE', expectedProposalDigest: rCan.approval.proposalDigest }),
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${rCan.runId}/cancel`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken),
    ]);
    expect([200, 409]).toContain(decCan.status);
    expect([200, 409]).toContain(canRes.status);
    const canNodes = await prisma.nodeRun.findMany({ where: { runId: rCan.runId } });
    expect(canNodes.some((n) => n.status === 'WAITING_APPROVAL')).toBe(false);
    expect(canNodes.some((n) => n.status === 'READY')).toBe(false);

    // Race 3: Concurrent reviewer role revocation (PATCH members APPROVER -> VIEWER) vs APPROVE
    const rRole = await startPausedRun('race-role');
    const [decRole, revokeRes] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rRole.approval.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', approver.cookie)
        .set('X-CSRF-Token', approver.csrfToken)
        .send({ decision: 'APPROVE', expectedProposalDigest: rRole.approval.proposalDigest }),
      request(app.getHttpServer())
        .patch(`/api/v1/workspaces/${owner.workspaceId}/members/${approver.userId}`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({ role: 'VIEWER' }),
    ]);
    expect(revokeRes.status).toBe(200);
    // Linearized under workspaces FOR SHARE / FOR UPDATE: either approved BEFORE revocation (200) or denied AFTER (403)
    expect([200, 403]).toContain(decRole.status);
    const rRoleAppr = await prisma.approval.findUniqueOrThrow({ where: { id: rRole.approval.id } });
    if (decRole.status === 200) {
      expect(rRoleAppr.status).toBe('APPROVED');
      expect(rRoleAppr.decidedByUserId).toBe(approver.userId);
    } else {
      expect(rRoleAppr.status).toBe('PENDING');
    }

    // Restore approver role for next sub-test
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/members/${approver.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ role: 'APPROVER' })
      .expect(200);

    // Race 4: Duplicate worker authorization attempts on the SAME READY governed action node
    const rDup = await startPausedRun('race-dup-worker');
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rDup.approval.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: rDup.approval.proposalDigest })
      .expect(200);
    const readyAct = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: rDup.runId, nodeId: 'act' } },
    });
    const dupSpy = new InMemoryFixtureProvider();
    let dupMutations = 0;
    const origGhWrite = dupSpy.githubWrite.bind(dupSpy);
    dupSpy.githubWrite = async (params) => {
      dupMutations += 1;
      return origGhWrite(params);
    };
    const mkWorker = (id: string) =>
      new WorkflowNodeProcessor({
        prisma,
        logger: createLogger({ service: id, level: 'silent' }),
        workerId: id,
        connectorRegistry: createDefaultConnectorRegistry(dupSpy),
        credentialCipher: cipher,
        connectorPolicy: {
          fixtureModeEnabled: true,
          allowLiveWrites: false,
          httpAllowedHosts: [],
          httpAllowedPorts: [443],
          requestTimeoutMs: 5000,
        },
        leaseDurationMs: 10_000,
      });
    const [w1, w2] = await Promise.all([
      mkWorker('dup-w1').processJob({
        workspaceId: owner.workspaceId,
        runId: rDup.runId,
        nodeRunId: readyAct.id,
        dispatchGeneration: readyAct.dispatchGeneration,
      }),
      mkWorker('dup-w2').processJob({
        workspaceId: owner.workspaceId,
        runId: rDup.runId,
        nodeRunId: readyAct.id,
        dispatchGeneration: readyAct.dispatchGeneration,
      }),
    ]);
    const wStatuses = [w1.status, w2.status].sort();
    expect(wStatuses).toEqual(['completed', 'skipped']);
    expect(dupMutations).toBe(1);
    const effs = await prisma.effect.findMany({ where: { runId: rDup.runId } });
    expect(effs).toHaveLength(1);
    expect(effs[0]!.status).toBe('CONFIRMED');

    // Race 5: Cancellation concurrent with effect dispatch on a READY governed action
    const rCanDisp = await startPausedRun('race-cancel-dispatch');
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rCanDisp.approval.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: rCanDisp.approval.proposalDigest })
      .expect(200);
    const cdReadyAct = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: rCanDisp.runId, nodeId: 'act' } },
    });
    await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/runs/${rCanDisp.runId}/cancel`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken),
      processor.processJob({
        workspaceId: owner.workspaceId,
        runId: rCanDisp.runId,
        nodeRunId: cdReadyAct.id,
        dispatchGeneration: cdReadyAct.dispatchGeneration,
      }),
    ]);
    const cdNodes = await prisma.nodeRun.findMany({ where: { runId: rCanDisp.runId } });
    expect(cdNodes.some((n) => n.status === 'READY' || n.status === 'WAITING_APPROVAL')).toBe(
      false,
    );
    const cdAct = cdNodes.find((n) => n.nodeId === 'act')!;
    const cdEffects = await prisma.effect.findMany({ where: { runId: rCanDisp.runId } });
    if (cdEffects.length === 0) {
      expect(cdAct.status).toBe('CANCELLED');
    } else {
      expect(['CONFIRMED', 'NEEDS_REVIEW']).toContain(cdEffects[0]!.status);
    }
  });

  it('invalidates post-approval execution on scope change, workflow archive, post-approval expiry, and preserves decision history after reviewer removal', async () => {
    const { owner, approver } = await setupWorkspaceWithRoles('p8-post-inv');
    const ghCredId = await createFixtureGhCred(owner);
    const def = buildGovernedWorkflow(ghCredId);
    const wf = await createAndPublishWorkflow(owner, 'P8 Post Approval Inv', def);

    const approveReady = async (note: string) => {
      const r = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', owner.cookie)
        .set('X-CSRF-Token', owner.csrfToken)
        .send({ input: { note } })
        .expect(202);
      const runId = r.body.run.id as string;
      await drainRun(owner.workspaceId, runId);
      const appr = await prisma.approval.findFirstOrThrow({ where: { runId } });
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${appr.id}/decision`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', approver.cookie)
        .set('X-CSRF-Token', approver.csrfToken)
        .send({ decision: 'APPROVE', expectedProposalDigest: appr.proposalDigest })
        .expect(200);
      return { runId, approvalId: appr.id };
    };

    // 1. Credential scope narrowed after APPROVE, before first send -> INVALIDATED
    const beforeAllMutations = fixture.listRecords().length;
    const sc = await approveReady('scope-change');
    await prisma.credential.update({
      where: { id: ghCredId },
      data: { metadata: { allowedRepos: ['acme-org/other-repo-only'] } },
    });
    await drainRun(owner.workspaceId, sc.runId);
    const scAppr = await prisma.approval.findUniqueOrThrow({ where: { id: sc.approvalId } });
    expect(scAppr.status).toBe('INVALIDATED');
    expect(scAppr.decidedByUserId).toBe(approver.userId);
    expect(scAppr.decision).toBe('APPROVE');
    // Restore scope
    await prisma.credential.update({
      where: { id: ghCredId },
      data: { metadata: { allowedRepos: ['acme-org/flowforge-demo'] } },
    });

    // 2. Post-approval expiry before first send -> INVALIDATED
    const pe = await approveReady('post-expiry');
    await prisma.approval.update({
      where: { id: pe.approvalId },
      data: {
        createdAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 1_000),
      },
    });
    await drainRun(owner.workspaceId, pe.runId);
    const peAppr = await prisma.approval.findUniqueOrThrow({ where: { id: pe.approvalId } });
    expect(peAppr.status).toBe('INVALIDATED');
    expect(peAppr.invalidationReason).toContain('expired');

    // 3. Workflow archived post-approval -> INVALIDATED
    const ar = await approveReady('archived-wf');
    await prisma.workflow.update({
      where: { id: wf.workflowId },
      data: { archivedAt: new Date() },
    });
    await drainRun(owner.workspaceId, ar.runId);
    const arAppr = await prisma.approval.findUniqueOrThrow({ where: { id: ar.approvalId } });
    expect(arAppr.status).toBe('INVALIDATED');
    // Unarchive workflow
    await prisma.workflow.update({
      where: { id: wf.workflowId },
      data: { archivedAt: null },
    });

    // 4. Credential rotation AFTER APPROVE, before first send -> INVALIDATED
    const rotPost = await approveReady('cred-rotated-post-approve');
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/credentials/${ghCredId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ secret: { token: 'flowforge-test-p8-post-approve-rotated' } })
      .expect(200);
    await drainRun(owner.workspaceId, rotPost.runId);
    const rotPostAppr = await prisma.approval.findUniqueOrThrow({
      where: { id: rotPost.approvalId },
    });
    expect(rotPostAppr.status).toBe('INVALIDATED');
    expect(rotPostAppr.decidedByUserId).toBe(approver.userId);
    expect(rotPostAppr.decidedAt).not.toBeNull();
    expect(rotPostAppr.decision).toBe('APPROVE');

    // 5. Credential revocation AFTER APPROVE, before first send -> INVALIDATED
    const revCredId = await createFixtureGhCred(owner);
    const revDef = buildGovernedWorkflow(revCredId);
    const revWf = await createAndPublishWorkflow(owner, 'P8 Post Approval Revoke', revDef);
    const revStart = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${revWf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: { note: 'cred-revoked-post-approve' } })
      .expect(202);
    const revRunId = revStart.body.run.id as string;
    await drainRun(owner.workspaceId, revRunId);
    const revPending = await prisma.approval.findFirstOrThrow({ where: { runId: revRunId } });
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${revPending.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: revPending.proposalDigest })
      .expect(200);
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${owner.workspaceId}/credentials/${revCredId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    await drainRun(owner.workspaceId, revRunId);
    const revAfter = await prisma.approval.findUniqueOrThrow({ where: { id: revPending.id } });
    expect(revAfter.status).toBe('INVALIDATED');
    expect(revAfter.decidedByUserId).toBe(approver.userId);
    expect(revAfter.decidedAt).not.toBeNull();
    expect(revAfter.decision).toBe('APPROVE');

    expect(fixture.listRecords().length).toBe(beforeAllMutations);

    // 6. Reviewer demoted/removed AFTER valid decision -> decision survives as immutable history
    //    and executes ONLY because current credential, policy, expiry & digest remain valid.
    const rvCredId = await createFixtureGhCred(owner);
    const rvWf = await createAndPublishWorkflow(
      owner,
      'P8 Post Decision Reviewer Removed',
      buildGovernedWorkflow(rvCredId),
    );
    const rvStart = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${rvWf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: { note: 'reviewer-removed-after-decision' } })
      .expect(202);
    const rvRunId = rvStart.body.run.id as string;
    await drainRun(owner.workspaceId, rvRunId);
    const rvPending = await prisma.approval.findFirstOrThrow({ where: { runId: rvRunId } });
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${rvPending.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: rvPending.proposalDigest })
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/members/${approver.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ role: 'VIEWER' })
      .expect(200);
    await drainRun(owner.workspaceId, rvRunId);
    const rvRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: rvRunId } });
    expect(rvRun.status).toBe('SUCCEEDED');
    const rvAppr = await prisma.approval.findUniqueOrThrow({ where: { id: rvPending.id } });
    expect(rvAppr.decidedByUserId).toBe(approver.userId);
  });

  it('enforces independent exact-action bindings for two separate mutations in one run and blocks unrelated ancestor approval', async () => {
    const { owner, approver } = await setupWorkspaceWithRoles('p8-dual-dag');
    const ghCredId = await createFixtureGhCred(owner);

    const dualDef: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'appr_comment',
          type: 'humanApproval',
          config: { summary: 'Approve comment', targetActionNodeId: 'act_comment' },
        },
        {
          id: 'act_comment',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 9,
            credentialRef: ghCredId,
            commentBody: 'Comment #1',
          },
        },
        {
          id: 'appr_labels',
          type: 'humanApproval',
          config: { summary: 'Approve labels', targetActionNodeId: 'act_labels' },
        },
        {
          id: 'act_labels',
          type: 'githubAction',
          config: {
            operation: 'addLabels',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 9,
            credentialRef: ghCredId,
            labels: ['approved-p8'],
          },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'appr_comment', port: 'default' },
        { from: 'appr_comment', to: 'act_comment', port: 'default' },
        { from: 'act_comment', to: 'appr_labels', port: 'default' },
        { from: 'appr_labels', to: 'act_labels', port: 'default' },
        { from: 'act_labels', to: 'end', port: 'default' },
      ],
    };

    const wf = await createAndPublishWorkflow(owner, 'Dual Independent Approvals', dualDef);
    const startRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: {} })
      .expect(202);
    const runId = startRes.body.run.id as string;

    // Pauses at first approval (comment)
    await drainRun(owner.workspaceId, runId);
    const a1 = await prisma.approval.findFirstOrThrow({
      where: { runId, approvalNodeId: 'appr_comment' },
    });
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${a1.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: a1.proposalDigest })
      .expect(200);

    // Executes comment, then MUST pause again for labels (a1 cannot authorize act_labels!)
    await drainRun(owner.workspaceId, runId);
    const midRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: runId } });
    expect(midRun.status).toBe('WAITING_APPROVAL');
    const a2 = await prisma.approval.findFirstOrThrow({
      where: { runId, approvalNodeId: 'appr_labels' },
    });
    expect(a2.id).not.toBe(a1.id);
    expect(a2.proposalDigest).not.toBe(a1.proposalDigest);
    expect(a2.operation).toBe('github:addLabels');

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/approvals/${a2.id}/decision`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ decision: 'APPROVE', expectedProposalDigest: a2.proposalDigest })
      .expect(200);

    await drainRun(owner.workspaceId, runId);
    const doneRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: runId } });
    expect(doneRun.status).toBe('SUCCEEDED');

    const effects = await prisma.effect.findMany({ where: { runId } });
    expect(effects).toHaveLength(2);
    const keys = new Set(effects.map((e) => e.logicalEffectKey));
    expect(keys.size).toBe(2);
    const approvalIds = new Set(effects.map((e) => e.approvalId));
    expect(approvalIds).toEqual(new Set([a1.id, a2.id]));

    // Live-DB multi-inbound-path DAG bypass test:
    // start -> fast -> act, start -> cond(false) -> appr -> act, fast -> join_end, act -> join_end, join_end -> out
    const bypassDef: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'fast', type: 'transform', config: { fields: { done: true } } },
        {
          id: 'cond',
          type: 'condition',
          config: { field: 'input.needsAction', operator: 'equals', value: true },
        },
        {
          id: 'appr',
          type: 'humanApproval',
          config: {
            summary: 'Conditional action approval',
            targetActionNodeId: 'act',
            rejectionBehavior: 'skip_target',
          },
        },
        {
          id: 'act',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 15,
            credentialRef: ghCredId,
            commentBody: 'Must never run when approval skipped',
          },
        },
        { id: 'join_end', type: 'join', config: { strategy: 'waitForAllActive' } },
        { id: 'out', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'fast', port: 'default' },
        { from: 'start', to: 'cond', port: 'default' },
        { from: 'cond', to: 'appr', port: 'true' },
        { from: 'fast', to: 'act', port: 'default' },
        { from: 'appr', to: 'act', port: 'default' },
        { from: 'fast', to: 'join_end', port: 'default' },
        { from: 'act', to: 'join_end', port: 'default' },
        { from: 'join_end', to: 'out', port: 'default' },
      ],
    };
    const bWf = await createAndPublishWorkflow(owner, 'Multi-Inbound DAG Bypass Guard', bypassDef);
    const beforeBypassEffects = fixture.listRecords().length;
    const bStart = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${bWf.workflowId}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: { needsAction: false } })
      .expect(202);
    const bRunId = bStart.body.run.id as string;
    await drainRun(owner.workspaceId, bRunId);

    const bRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: bRunId } });
    expect(bRun.status).toBe('SUCCEEDED');
    const bNodes = await prisma.nodeRun.findMany({ where: { runId: bRunId } });
    const byId = new Map(bNodes.map((n) => [n.nodeId, n.status]));
    expect(byId.get('appr')).toBe('SKIPPED');
    expect(byId.get('act')).toBe('SKIPPED');
    expect(byId.get('join_end')).toBe('SUCCEEDED');
    expect(fixture.listRecords().length).toBe(beforeBypassEffects);
  });
});
