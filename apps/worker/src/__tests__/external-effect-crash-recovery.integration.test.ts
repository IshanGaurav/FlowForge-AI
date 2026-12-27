import { fork } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowNodeJobPayload } from '@flowforge/contracts';
import {
  CredentialCipher,
  createDefaultConnectorRegistry,
  type FixtureProviderClient,
  type ReconciliationResult,
} from '@flowforge/connectors';
import { createPrismaClient, type Prisma, type PrismaClient } from '@flowforge/database';
import { initializeRunGraph } from '@flowforge/engine';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { RecoveryReconciler } from '../../../scheduler/src/services/recovery-reconciler.service';
import { WorkflowNodeProcessor } from '../workflow-processor';

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface ChildMessage {
  type: string;
  effectId?: string;
  nodeRunId?: string;
  fenceToken?: string;
  workerId?: string;
  message?: string;
}

describe('Real External-Effect Crash & Reconciliation Experiment (Phase 6)', () => {
  const logger = createLogger({ service: 'effect-crash-exp', level: 'silent' });
  const testQueueName = `ff-eff-crash-${randomUUID().slice(0, 8)}`;
  const keyB64 = randomBytes(32).toString('base64');
  const cipher = CredentialCipher.fromEnv('v1', `v1:${keyB64}`);
  const leaseDurationMs = 1000;

  let server: Server;
  let serverUrl: string;
  let ghOutboundRequests = 0;
  let slackOutboundRequests = 0;
  const ghComments: Array<{ logicalEffectKey: string; externalRef: string; body: string }> = [];
  const slackMessages: Array<{ logicalEffectKey: string; externalRef: string; text: string }> = [];

  let prisma: PrismaClient;
  let queueConn: Redis;
  let queue: Queue<WorkflowNodeJobPayload>;
  let workspaceId: string;
  let userId: string;
  let ghCredId: string;
  let slackCredId: string;

  function createHttpFixtureClient(baseUrl: string): FixtureProviderClient {
    return {
      async githubRead() {
        return { fixtureMode: true };
      },
      async githubWrite(params) {
        const res = await fetch(`${baseUrl}/github/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        return (await res.json()) as { externalRef: string; output: Record<string, unknown> };
      },
      async githubLookupEffect(params) {
        const res = await fetch(
          `${baseUrl}/github/comments?logicalEffectKey=${encodeURIComponent(params.logicalEffectKey)}`,
        );
        return (await res.json()) as ReconciliationResult;
      },
      async slackPost(params) {
        const res = await fetch(`${baseUrl}/slack/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        return (await res.json()) as { externalRef: string; output: Record<string, unknown> };
      },
      async slackLookupEffect(params) {
        const res = await fetch(
          `${baseUrl}/slack/messages?logicalEffectKey=${encodeURIComponent(params.logicalEffectKey)}`,
        );
        return (await res.json()) as ReconciliationResult;
      },
      async httpRequest() {
        return { status: 200, output: { fixtureMode: true } };
      },
      async httpLookupEffect() {
        return { status: 'uncertain', note: 'unused' };
      },
    };
  }

  async function seedRun(def: WorkflowDefinition) {
    const wf = await prisma.workflow.create({
      data: {
        workspaceId,
        name: `Eff Crash WF ${randomUUID().slice(0, 6)}`,
        draftDefinition: def as unknown as Prisma.InputJsonValue,
        draftRevision: 1,
        createdByUserId: userId,
      },
    });
    const ver = await prisma.workflowVersion.create({
      data: {
        workspaceId,
        workflowId: wf.id,
        version: 1,
        definition: def as unknown as Prisma.InputJsonValue,
        digest: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        publishedByUserId: userId,
      },
    });
    const graphInit = initializeRunGraph(def);
    const run = await prisma.workflowRun.create({
      data: {
        workspaceId,
        workflowId: wf.id,
        workflowVersionId: ver.id,
        initiatedByUserId: userId,
        triggerType: 'MANUAL',
        input: {},
        status: 'QUEUED',
      },
    });
    await prisma.nodeRun.createMany({
      data: graphInit.nodes.map((n) => ({
        workspaceId,
        runId: run.id,
        nodeId: n.nodeId,
        nodeType: n.nodeType,
        status: n.status,
        dispatchGeneration: n.dispatchGeneration,
      })),
    });
    await prisma.edgeRun.createMany({
      data: graphInit.edges.map((e) => ({
        workspaceId,
        runId: run.id,
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        port: e.port,
        state: e.state,
      })),
    });
    return run;
  }

  async function spawnAndKillAfterExternalWrite(params: {
    runId: string;
    nodeRunId: string;
    dispatchGeneration: number;
    workerId: string;
  }): Promise<ChildMessage> {
    const childPath = resolve(__dirname, 'effect-crash-child-worker.ts');
    const cfg = {
      databaseUrl: process.env.DATABASE_URL!,
      encryptionKeyVersion: 'v1',
      encryptionKeys: `v1:${keyB64}`,
      fixtureServerUrl: serverUrl,
      workspaceId,
      runId: params.runId,
      nodeRunId: params.nodeRunId,
      dispatchGeneration: params.dispatchGeneration,
      leaseDurationMs,
      workerId: params.workerId,
    };

    const child = fork(childPath, [JSON.stringify(cfg)], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });

    const msg = await new Promise<ChildMessage>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectMsg(new Error('Timed out waiting for child worker EFFECT_SENT_BEFORE_COMMIT'));
      }, 15_000);
      child.once('message', (m: ChildMessage) => {
        clearTimeout(timer);
        if (m.type === 'ERROR') {
          rejectMsg(new Error(m.message ?? 'Child worker error'));
        } else {
          resolveMsg(m);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectMsg(new Error(`Child worker exited unexpectedly with code ${code}`));
      });
    });

    child.kill('SIGKILL');
    await new Promise<void>((r) => child.once('exit', () => r()));
    return msg;
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL);
    queueConn = new Redis(process.env.VALKEY_URL!, { maxRetriesPerRequest: null });
    queue = new Queue<WorkflowNodeJobPayload>(testQueueName, { connection: queueConn });

    // Local loopback HTTP fixture server simulating external GitHub + Slack providers.
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/github/comments') {
        ghOutboundRequests += 1;
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const data = JSON.parse(body) as { logicalEffectKey: string; commentBody?: string };
          const externalRef = `gh-comment-${ghComments.length + 1}`;
          ghComments.push({
            logicalEffectKey: data.logicalEffectKey,
            externalRef,
            body: `${data.commentBody ?? ''}\n<!-- flowforge-effect:${data.logicalEffectKey} -->`,
          });
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              externalRef,
              output: { fixtureMode: true, externalRef, operation: 'addComment' },
            }),
          );
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/github/comments') {
        const key = url.searchParams.get('logicalEffectKey') ?? '';
        const found = ghComments.find((c) => c.logicalEffectKey === key);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (found) {
          res.end(
            JSON.stringify({
              status: 'confirmed',
              externalRef: found.externalRef,
              output: { fixtureMode: true, reconciled: true, externalRef: found.externalRef },
              note: 'Matched idempotency marker in local fixture HTTP server.',
            }),
          );
        } else {
          res.end(JSON.stringify({ status: 'not_found', note: 'No comment found with marker.' }));
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/slack/messages') {
        slackOutboundRequests += 1;
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const data = JSON.parse(body) as { logicalEffectKey: string; text: string };
          const externalRef = `slack-ts-${slackMessages.length + 1}`;
          slackMessages.push({
            logicalEffectKey: data.logicalEffectKey,
            externalRef,
            text: data.text,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              externalRef,
              output: { fixtureMode: true, externalRef, channel: '#ops' },
            }),
          );
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/slack/messages') {
        // Intentionally unconfirmable (Slack incoming webhook / non-idempotent post).
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'uncertain',
            note: 'Slack delivery cannot be confirmed reliably after worker crash; refusing blind resend.',
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed binding fixture server');
    serverUrl = `http://127.0.0.1:${addr.port}`;

    const user = await prisma.user.create({
      data: { email: createTestEmail('eff-crash'), passwordHash: 'DISABLED_TEST_HASH' },
    });
    const ws = await prisma.workspace.create({
      data: { name: 'Effect Crash WS', slug: `eff-crash-${randomUUID().slice(0, 8)}` },
    });
    await prisma.membership.create({
      data: { workspaceId: ws.id, userId: user.id, role: 'OWNER' },
    });
    userId = user.id;
    workspaceId = ws.id;

    ghCredId = randomUUID();
    const ghEnv = cipher.encryptSecret(
      { token: 'fixture-gh-crash-token' },
      { workspaceId, credentialId: ghCredId, type: 'GITHUB_TOKEN' },
    );
    await prisma.credential.create({
      data: {
        id: ghCredId,
        workspaceId,
        type: 'GITHUB_TOKEN',
        label: 'GH Crash Fixture',
        ciphertext: new Uint8Array(ghEnv.ciphertext),
        nonce: new Uint8Array(ghEnv.nonce),
        authTag: new Uint8Array(ghEnv.authTag),
        keyVersion: ghEnv.keyVersion,
        metadata: { allowedRepos: ['acme/crash'] },
        isFixture: true,
      },
    });

    slackCredId = randomUUID();
    const slackEnv = cipher.encryptSecret(
      { botToken: 'flowforge-test-slack-crash-fixture' },
      { workspaceId, credentialId: slackCredId, type: 'SLACK_BOT_TOKEN' },
    );
    await prisma.credential.create({
      data: {
        id: slackCredId,
        workspaceId,
        type: 'SLACK_BOT_TOKEN',
        label: 'Slack Crash Fixture',
        ciphertext: new Uint8Array(slackEnv.ciphertext),
        nonce: new Uint8Array(slackEnv.nonce),
        authTag: new Uint8Array(slackEnv.authTag),
        keyVersion: slackEnv.keyVersion,
        metadata: { allowedChannels: ['#ops'] },
        isFixture: true,
      },
    });
  });

  afterAll(async () => {
    await new Promise<void>((r) => server?.close(() => r()));
    await prisma.workflowRun.deleteMany({ where: { workspaceId } });
    await prisma.workflow.updateMany({ where: { workspaceId }, data: { activeVersionId: null } });
    await prisma.workflow.deleteMany({ where: { workspaceId } });
    await prisma.credential.deleteMany({ where: { workspaceId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    queueConn.disconnect();
    await prisma.$disconnect();
  });

  it('Experiment A: reconciles GitHub comment after SIGKILL with ZERO duplicates and rejects stale commit', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'gh_comment',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme',
            repo: 'crash',
            issueNumber: 1,
            commentBody: 'Crash-safe triage note',
            credentialRef: ghCredId,
          },
        },
        { id: 'end', type: 'output', config: { label: 'done' } },
      ],
      edges: [
        { from: 'start', to: 'gh_comment', port: 'default' },
        { from: 'gh_comment', to: 'end', port: 'default' },
      ],
    };

    const run = await seedRun(def);
    const fixtureRegistry = createDefaultConnectorRegistry(createHttpFixtureClient(serverUrl));
    const processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      connectorRegistry: fixtureRegistry,
      credentialCipher: cipher,
    });

    // Execute start node
    const startNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'start' } },
    });
    await processor.processJob({
      workspaceId,
      runId: run.id,
      nodeRunId: startNode.id,
      dispatchGeneration: 1,
    });

    const commentNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'gh_comment' } },
    });

    // Spawn real child worker and SIGKILL immediately after HTTP POST succeeds externally.
    const crashMsg = await spawnAndKillAfterExternalWrite({
      runId: run.id,
      nodeRunId: commentNode.id,
      dispatchGeneration: 1,
      workerId: 'child-worker-exp-a',
    });

    expect(ghComments).toHaveLength(1);
    const effectBefore = await prisma.effect.findUniqueOrThrow({
      where: { id: crashMsg.effectId! },
    });
    expect(effectBefore.status).toBe('IN_FLIGHT');

    // Wait for lease expiration (DB clock)
    const recoveryStartMs = Date.now();
    await wait(leaseDurationMs + 250);

    const reconciler = new RecoveryReconciler({
      prisma,
      queue,
      logger,
      connectorRegistry: fixtureRegistry,
      credentialCipher: cipher,
    });
    const recovered = await reconciler.reapExpiredWorkerLeases(10);
    const recoveryDurationMs = Date.now() - recoveryStartMs;
    expect(recovered).toBe(1);

    // Exactly ONE comment externally (zero duplicates!)
    expect(ghOutboundRequests).toBe(1);
    expect(ghComments).toHaveLength(1);

    const effectAfter = await prisma.effect.findUniqueOrThrow({
      where: { id: crashMsg.effectId! },
    });
    expect(effectAfter.status).toBe('CONFIRMED');
    expect(effectAfter.reconciliationCount).toBe(1);

    // Stale commit from killed worker must be rejected safely
    const stale = await processor.commitFencedResult({
      workspaceId,
      runId: run.id,
      nodeRunId: commentNode.id,
      nodeId: 'gh_comment',
      attemptNo: 1,
      dispatchGeneration: 1,
      fenceToken: BigInt(crashMsg.fenceToken!),
      workerId: 'child-worker-exp-a',
      maxAttempts: 3,
      result: { output: { stale: true }, activePorts: ['default'] },
    });
    expect(stale.status).toBe('stale_rejected');

    // Finish downstream output node -> run SUCCEEDED
    const endNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'end' } },
    });
    expect(endNode.status).toBe('READY');
    await processor.processJob({
      workspaceId,
      runId: run.id,
      nodeRunId: endNode.id,
      dispatchGeneration: endNode.dispatchGeneration,
    });

    const finalRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(finalRun.status).toBe('SUCCEEDED');
    expect(ghComments).toHaveLength(1);

    const attempts = await prisma.nodeAttempt.findMany({
      where: { nodeRunId: commentNode.id },
      orderBy: { attemptNo: 'asc' },
    });
    console.log(
      JSON.stringify({
        experiment: 'phase6-effect-crash-experiment-a',
        outboundMutationRequests: ghOutboundRequests,
        providerRecordedMutations: ghComments.length,
        recoveryDurationMs,
        attemptHistory: attempts.map((a) => ({
          attemptNo: a.attemptNo,
          status: a.status,
          fenceToken: a.fenceToken.toString(),
          workerId: a.workerId,
        })),
        effectStatus: effectAfter.status,
        reconciliationCount: effectAfter.reconciliationCount,
        finalWorkflowStatus: finalRun.status,
        staleCommitRejected: stale.status === 'stale_rejected',
      }),
    );
  });

  it('Experiment B: transitions unconfirmable Slack write after SIGKILL to NEEDS_REVIEW without blind resend', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'slack_post',
          type: 'slackNotify',
          config: {
            channel: '#ops',
            messageTemplate: 'Critical alert fired',
            credentialRef: slackCredId,
          },
        },
        { id: 'end', type: 'output', config: { label: 'done' } },
      ],
      edges: [
        { from: 'start', to: 'slack_post', port: 'default' },
        { from: 'slack_post', to: 'end', port: 'default' },
      ],
    };

    const run = await seedRun(def);
    const fixtureRegistry = createDefaultConnectorRegistry(createHttpFixtureClient(serverUrl));
    const processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      connectorRegistry: fixtureRegistry,
      credentialCipher: cipher,
    });

    const startNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'start' } },
    });
    await processor.processJob({
      workspaceId,
      runId: run.id,
      nodeRunId: startNode.id,
      dispatchGeneration: 1,
    });

    const slackNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'slack_post' } },
    });

    const crashMsg = await spawnAndKillAfterExternalWrite({
      runId: run.id,
      nodeRunId: slackNode.id,
      dispatchGeneration: 1,
      workerId: 'child-worker-exp-b',
    });

    expect(slackMessages).toHaveLength(1);

    const recoveryStartMs = Date.now();
    await wait(leaseDurationMs + 250);

    const reconciler = new RecoveryReconciler({
      prisma,
      queue,
      logger,
      connectorRegistry: fixtureRegistry,
      credentialCipher: cipher,
    });
    const recovered = await reconciler.reapExpiredWorkerLeases(10);
    const recoveryDurationMs = Date.now() - recoveryStartMs;
    expect(recovered).toBe(1);

    // Zero blind resends!
    expect(slackOutboundRequests).toBe(1);
    expect(slackMessages).toHaveLength(1);

    const effectAfter = await prisma.effect.findUniqueOrThrow({
      where: { id: crashMsg.effectId! },
    });
    expect(effectAfter.status).toBe('NEEDS_REVIEW');

    const slackNodeAfter = await prisma.nodeRun.findUniqueOrThrow({
      where: { id: slackNode.id },
    });
    expect(slackNodeAfter.status).toBe('NEEDS_REVIEW');

    const endNodeAfter = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'end' } },
    });
    expect(endNodeAfter.status).toBe('CANCELLED');

    const finalRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(finalRun.status).toBe('NEEDS_REVIEW');
    expect(finalRun.stopReason).toBe('EFFECT_NEEDS_REVIEW');

    const stale = await processor.commitFencedResult({
      workspaceId,
      runId: run.id,
      nodeRunId: slackNode.id,
      nodeId: 'slack_post',
      attemptNo: 1,
      dispatchGeneration: 1,
      fenceToken: BigInt(crashMsg.fenceToken!),
      workerId: 'child-worker-exp-b',
      maxAttempts: 3,
      result: { output: { stale: true }, activePorts: ['default'] },
    });
    expect(stale.status).toBe('stale_rejected');

    const attempts = await prisma.nodeAttempt.findMany({
      where: { nodeRunId: slackNode.id },
      orderBy: { attemptNo: 'asc' },
    });
    console.log(
      JSON.stringify({
        experiment: 'phase6-effect-crash-experiment-b',
        outboundMutationRequests: slackOutboundRequests,
        providerRecordedMutations: slackMessages.length,
        recoveryDurationMs,
        attemptHistory: attempts.map((a) => ({
          attemptNo: a.attemptNo,
          status: a.status,
          fenceToken: a.fenceToken.toString(),
          workerId: a.workerId,
        })),
        effectStatus: effectAfter.status,
        reconciliationCount: effectAfter.reconciliationCount,
        finalWorkflowStatus: finalRun.status,
        downstreamStatus: endNodeAfter.status,
        staleCommitRejected: stale.status === 'stale_rejected',
      }),
    );
  });
});
