import { randomBytes, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@flowforge/contracts';
import {
  CredentialCipher,
  InMemoryFixtureProvider,
  ValkeyConnectorQuota,
  computeEffectRequestDigest,
  computeLogicalEffectKey,
  createDefaultConnectorRegistry,
} from '@flowforge/connectors';
import { createPrismaClient, type Prisma, type PrismaClient } from '@flowforge/database';
import { initializeRunGraph } from '@flowforge/engine';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { WorkflowNodeProcessor } from '../workflow-processor';

describe('Phase 6 Connectors, External Effect Ledger, Quotas & NEEDS_REVIEW (integration)', () => {
  const logger = createLogger({ service: 'phase6-worker-it', level: 'silent' });
  const keyB64 = randomBytes(32).toString('base64');
  const cipher = CredentialCipher.fromEnv('v1', `v1:${keyB64}`);

  let prisma: PrismaClient;
  let redis: Redis;
  let workspaceId: string;
  let userId: string;
  let ghFixtureCredId: string;
  let slackFixtureCredId: string;
  let revokedCredId: string;

  async function seedRun(def: WorkflowDefinition, input: Record<string, unknown> = {}) {
    const wf = await prisma.workflow.create({
      data: {
        workspaceId,
        name: `P6 WF ${randomUUID().slice(0, 6)}`,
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
        input: input as Prisma.InputJsonValue,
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
    if (graphInit.edges.length > 0) {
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
    }
    return run;
  }

  async function createCred(
    type: 'GITHUB_TOKEN' | 'SLACK_BOT_TOKEN',
    label: string,
    secret: Record<string, unknown>,
    metadata: Record<string, unknown>,
    isFixture: boolean,
    revoked = false,
  ): Promise<string> {
    const id = randomUUID();
    const env = cipher.encryptSecret(secret, { workspaceId, credentialId: id, type });
    await prisma.credential.create({
      data: {
        id,
        workspaceId,
        type,
        label,
        ciphertext: new Uint8Array(env.ciphertext),
        nonce: new Uint8Array(env.nonce),
        authTag: new Uint8Array(env.authTag),
        keyVersion: env.keyVersion,
        metadata: metadata as Prisma.InputJsonValue,
        isFixture,
        revokedAt: revoked ? new Date() : null,
      },
    });
    return id;
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL);
    redis = new Redis(process.env.VALKEY_URL!, { maxRetriesPerRequest: 1 });

    const user = await prisma.user.create({
      data: { email: createTestEmail('p6-worker'), passwordHash: 'DISABLED_TEST_HASH' },
    });
    const ws = await prisma.workspace.create({
      data: { name: 'P6 Worker WS', slug: `p6-worker-${randomUUID().slice(0, 8)}` },
    });
    await prisma.membership.create({
      data: { workspaceId: ws.id, userId: user.id, role: 'OWNER' },
    });
    userId = user.id;
    workspaceId = ws.id;

    ghFixtureCredId = await createCred(
      'GITHUB_TOKEN',
      'GH Fixture',
      { token: 'fixture-gh-token-value' },
      { allowedRepos: ['acme/demo'] },
      true,
    );
    slackFixtureCredId = await createCred(
      'SLACK_BOT_TOKEN',
      'Slack Fixture',
      { botToken: 'flowforge-test-slack-fixture-token' },
      { allowedChannels: ['#engineering'] },
      true,
    );
    revokedCredId = await createCred(
      'GITHUB_TOKEN',
      'Revoked GH Token',
      { token: 'fixture-revoked-token' },
      { allowedRepos: ['acme/demo'] },
      true,
      true,
    );
  });

  afterAll(async () => {
    await prisma.workflowRun.deleteMany({ where: { workspaceId } });
    await prisma.workflow.updateMany({ where: { workspaceId }, data: { activeVersionId: null } });
    await prisma.workflow.deleteMany({ where: { workspaceId } });
    await prisma.credential.deleteMany({ where: { workspaceId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    redis?.disconnect();
    await prisma.$disconnect();
  });

  it('executes fixture GitHub read/action and Slack notify with durable CONFIRMED effects and mention neutralization', async () => {
    const fixture = new InMemoryFixtureProvider();
    const registry = createDefaultConnectorRegistry(fixture);
    const quota = new ValkeyConnectorQuota(redis, { perWorkspacePerMin: 50, globalPerMin: 100 });
    const processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      connectorRegistry: registry,
      credentialCipher: cipher,
      connectorQuota: quota,
      connectorPolicy: {
        fixtureModeEnabled: true,
        allowLiveWrites: false,
        httpAllowedHosts: [],
        httpAllowedPorts: [443],
        requestTimeoutMs: 5000,
      },
    });

    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'gh_read',
          type: 'githubRead',
          config: {
            operation: 'getIssue',
            owner: 'acme',
            repo: 'demo',
            issueNumber: 7,
            credentialRef: ghFixtureCredId,
          },
        },
        {
          id: 'gh_act',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme',
            repo: 'demo',
            issueNumber: 7,
            commentBody: 'Triaged issue {{$input.title}}',
            credentialRef: ghFixtureCredId,
          },
        },
        {
          id: 'slack',
          type: 'slackNotify',
          config: {
            channel: '#engineering',
            messageTemplate: 'Heads up <!channel> @here about {{$input.title}}',
            credentialRef: slackFixtureCredId,
          },
        },
        { id: 'end', type: 'output', config: { label: 'done' } },
      ],
      edges: [
        { from: 'start', to: 'gh_read', port: 'default' },
        { from: 'gh_read', to: 'gh_act', port: 'default' },
        { from: 'gh_act', to: 'slack', port: 'default' },
        { from: 'slack', to: 'end', port: 'default' },
      ],
    };

    const run = await seedRun(def, { title: 'Latency spike' });

    for (const nodeId of ['start', 'gh_read', 'gh_act', 'slack', 'end']) {
      const node = await prisma.nodeRun.findUniqueOrThrow({
        where: { runId_nodeId: { runId: run.id, nodeId } },
      });
      const out = await processor.processJob({
        workspaceId,
        runId: run.id,
        nodeRunId: node.id,
        dispatchGeneration: node.dispatchGeneration,
      });
      expect(out.status).toBe('completed');
    }

    const finished = await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(finished.status).toBe('SUCCEEDED');

    const effects = await prisma.effect.findMany({ where: { runId: run.id } });
    expect(effects).toHaveLength(2);
    expect(effects.every((e) => e.status === 'CONFIRMED')).toBe(true);
    expect(effects.every((e) => e.transportMode === 'fixture')).toBe(true);

    // Ensure Slack mass mentions were neutralized
    const slackRecord = fixture.listRecords().find((r) => r.connectorKind === 'slack');
    expect(slackRecord).toBeDefined();
    expect(String(slackRecord!.payload.text)).not.toContain('<!channel>');
    expect(String(slackRecord!.payload.text)).not.toContain('@here');

    // Ensure ZERO plaintext secret values leaked into execution_events or outbox rows.
    const events = await prisma.executionEvent.findMany({ where: { runId: run.id } });
    const outboxRows = await prisma.outbox.findMany({ where: { runId: run.id } });
    const serializedAudit = JSON.stringify({ events, outboxRows });
    expect(serializedAudit).not.toContain('fixture-gh-token-value');
    expect(serializedAudit).not.toContain('flowforge-test-slack-fixture-token');
  });

  it('enforces live-write gate inside worker, prevents concurrent duplicate writes, and never masks unresolved effects during cancellation', async () => {
    // 1. Direct worker execution of a live-credential githubAction node (bypassing API) MUST fail before send.
    let liveSendCount = 0;
    const liveCredId = await createCred(
      'GITHUB_TOKEN',
      'Direct Worker Live Gate',
      { token: 'flowforge-test-live-gate-never-sent' },
      { allowedRepos: ['acme/demo'] },
      false,
    );
    const liveSpyFixture = new InMemoryFixtureProvider();
    const origWrite = liveSpyFixture.githubWrite.bind(liveSpyFixture);
    liveSpyFixture.githubWrite = async (params) => {
      liveSendCount += 1;
      return origWrite(params);
    };
    const liveProcessor = new WorkflowNodeProcessor({
      prisma,
      logger,
      connectorRegistry: createDefaultConnectorRegistry(liveSpyFixture),
      credentialCipher: cipher,
      connectorPolicy: {
        fixtureModeEnabled: true,
        allowLiveWrites: false,
        httpAllowedHosts: [],
        httpAllowedPorts: [443],
        requestTimeoutMs: 5000,
      },
    });
    const liveRun = await seedRun({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'gh_live',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme',
            repo: 'demo',
            issueNumber: 5,
            commentBody: 'Blocked',
            credentialRef: liveCredId,
          },
        },
      ],
      edges: [{ from: 'start', to: 'gh_live', port: 'default' }],
    });
    await liveProcessor.processJob({
      workspaceId,
      runId: liveRun.id,
      nodeRunId: (
        await prisma.nodeRun.findUniqueOrThrow({
          where: { runId_nodeId: { runId: liveRun.id, nodeId: 'start' } },
        })
      ).id,
      dispatchGeneration: 1,
    });
    const liveOut = await liveProcessor.processJob({
      workspaceId,
      runId: liveRun.id,
      nodeRunId: (
        await prisma.nodeRun.findUniqueOrThrow({
          where: { runId_nodeId: { runId: liveRun.id, nodeId: 'gh_live' } },
        })
      ).id,
      dispatchGeneration: 1,
    });
    expect(liveOut.status).toBe('failed');
    if (liveOut.status === 'failed') {
      expect(liveOut.errorCode).toBe('LIVE_WRITE_APPROVAL_REQUIRED');
    }
    expect(liveSendCount).toBe(0);

    // 2. Concurrent 2-worker race transmits at most 1 outbound external mutation.
    let raceSendCount = 0;
    const raceFixture = new InMemoryFixtureProvider();
    const origRaceWrite = raceFixture.githubWrite.bind(raceFixture);
    raceFixture.githubWrite = async (params) => {
      raceSendCount += 1;
      await new Promise((r) => setTimeout(r, 80));
      return origRaceWrite(params);
    };
    const raceRegistry = createDefaultConnectorRegistry(raceFixture);
    const w1 = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: 'race-w1',
      connectorRegistry: raceRegistry,
      credentialCipher: cipher,
    });
    const w2 = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: 'race-w2',
      connectorRegistry: raceRegistry,
      credentialCipher: cipher,
    });
    const raceRun = await seedRun({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'gh_race',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme',
            repo: 'demo',
            issueNumber: 6,
            commentBody: 'Concurrent write test',
            credentialRef: ghFixtureCredId,
          },
        },
      ],
      edges: [{ from: 'start', to: 'gh_race', port: 'default' }],
    });
    await w1.processJob({
      workspaceId,
      runId: raceRun.id,
      nodeRunId: (
        await prisma.nodeRun.findUniqueOrThrow({
          where: { runId_nodeId: { runId: raceRun.id, nodeId: 'start' } },
        })
      ).id,
      dispatchGeneration: 1,
    });
    const raceNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: raceRun.id, nodeId: 'gh_race' } },
    });
    await Promise.all([
      w1.processJob({
        workspaceId,
        runId: raceRun.id,
        nodeRunId: raceNode.id,
        dispatchGeneration: 1,
      }),
      w2.processJob({
        workspaceId,
        runId: raceRun.id,
        nodeRunId: raceNode.id,
        dispatchGeneration: 1,
      }),
    ]);
    expect(raceSendCount).toBe(1);

    // 3. Cancellation arriving while IN_FLIGHT effect hits ambiguous error MUST become NEEDS_REVIEW, NOT CANCELLED.
    const cancelRun = await seedRun({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'gh_cancel',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme',
            repo: 'demo',
            issueNumber: 8,
            commentBody: 'Cancel race',
            credentialRef: ghFixtureCredId,
          },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'gh_cancel', port: 'default' },
        { from: 'gh_cancel', to: 'end', port: 'default' },
      ],
    });
    const cancelFixture = new InMemoryFixtureProvider();
    cancelFixture.githubWrite = async () => {
      throw new Error('Socket hang up');
    };
    const cancelProcessor = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: 'cancel-w1',
      connectorRegistry: createDefaultConnectorRegistry(cancelFixture),
      credentialCipher: cipher,
      onAfterEffectInFlight: async () => {
        await prisma.workflowRun.update({
          where: { id: cancelRun.id },
          data: {
            status: 'CANCEL_REQUESTED',
            stopReason: 'USER_CANCELLED',
            cancelRequestedAt: new Date(),
          },
        });
      },
    });
    await cancelProcessor.processJob({
      workspaceId,
      runId: cancelRun.id,
      nodeRunId: (
        await prisma.nodeRun.findUniqueOrThrow({
          where: { runId_nodeId: { runId: cancelRun.id, nodeId: 'start' } },
        })
      ).id,
      dispatchGeneration: 1,
    });
    const cancelNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: cancelRun.id, nodeId: 'gh_cancel' } },
    });
    // Directly commit an ambiguous UNKNOWN_UNSAFE failure after run entered CANCEL_REQUESTED with IN_FLIGHT effect.
    const cancelEffectRun = await prisma.workflowRun.findUniqueOrThrow({
      where: { id: cancelRun.id },
    });
    expect(cancelEffectRun.status).toBe('RUNNING');
    const claim = await prisma.$transaction(async (tx) => {
      await tx.nodeRun.update({
        where: { id: cancelNode.id },
        data: {
          status: 'RUNNING',
          leaseOwner: 'cancel-w1',
          leaseUntil: new Date(Date.now() + 30_000),
          fenceToken: 1n,
          attemptCount: 1,
        },
      });
      await tx.nodeAttempt.create({
        data: {
          workspaceId,
          runId: cancelRun.id,
          nodeRunId: cancelNode.id,
          attemptNo: 1,
          dispatchGeneration: 1,
          fenceToken: 1n,
          workerId: 'cancel-w1',
          status: 'RUNNING',
        },
      });
      await tx.workflowRun.update({
        where: { id: cancelRun.id },
        data: {
          status: 'CANCEL_REQUESTED',
          stopReason: 'USER_CANCELLED',
          cancelRequestedAt: new Date(),
        },
      });
      return tx.effect.create({
        data: {
          workspaceId,
          runId: cancelRun.id,
          nodeRunId: cancelNode.id,
          logicalEffectKey: computeLogicalEffectKey({
            runId: cancelRun.id,
            nodeRunId: cancelNode.id,
            action: 'github:addComment',
          }),
          connectorKind: 'github',
          action: 'github:addComment',
          transportMode: 'fixture',
          requestDigest: computeEffectRequestDigest({
            connectorKind: 'github',
            action: 'github:addComment',
            target: { issueNumber: 8 },
          }),
          status: 'IN_FLIGHT',
          sentAt: new Date(),
        },
      });
    });

    const cancelCommitOut = await cancelProcessor.commitFencedResult({
      workspaceId,
      runId: cancelRun.id,
      nodeRunId: cancelNode.id,
      nodeId: 'gh_cancel',
      attemptNo: 1,
      dispatchGeneration: 1,
      fenceToken: 1n,
      workerId: 'cancel-w1',
      maxAttempts: 3,
      effectContext: { effectId: claim.id },
    });
    expect(cancelCommitOut.status).toBe('needs_review');

    const finalCancelRun = await prisma.workflowRun.findUniqueOrThrow({
      where: { id: cancelRun.id },
    });
    const finalCancelEffect = await prisma.effect.findUniqueOrThrow({ where: { id: claim.id } });
    expect(finalCancelRun.status).toBe('NEEDS_REVIEW');
    expect(finalCancelEffect.status).toBe('NEEDS_REVIEW');
  });

  it('rejects revoked credentials, digest conflicts, and fails closed when quota Valkey is unreachable', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'gh_read',
          type: 'githubRead',
          config: {
            operation: 'listIssues',
            owner: 'acme',
            repo: 'demo',
            credentialRef: revokedCredId,
          },
        },
      ],
      edges: [{ from: 'start', to: 'gh_read', port: 'default' }],
    };
    const run = await seedRun(def);
    const processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      connectorRegistry: createDefaultConnectorRegistry(),
      credentialCipher: cipher,
      connectorPolicy: {
        fixtureModeEnabled: true,
        allowLiveWrites: false,
        httpAllowedHosts: [],
        httpAllowedPorts: [443],
        requestTimeoutMs: 5000,
      },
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
    const ghNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'gh_read' } },
    });
    const revokedOut = await processor.processJob({
      workspaceId,
      runId: run.id,
      nodeRunId: ghNode.id,
      dispatchGeneration: 1,
    });
    expect(revokedOut.status).toBe('failed');
    if (revokedOut.status === 'failed') {
      expect(revokedOut.errorCode).toBe('CREDENTIAL_REVOKED');
    }

    // Fail-closed quota check when eval throws
    const brokenQuota = new ValkeyConnectorQuota(
      {
        eval: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
      { perWorkspacePerMin: 5, globalPerMin: 10 },
    );
    await expect(brokenQuota.consumeOrThrow(workspaceId, 'github')).rejects.toThrow(
      /failing closed/i,
    );

    // Digest conflict rejection on existing logicalEffectKey
    const conflictDef: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'gh_act',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme',
            repo: 'demo',
            issueNumber: 9,
            commentBody: 'Original',
            credentialRef: ghFixtureCredId,
          },
        },
      ],
      edges: [{ from: 'start', to: 'gh_act', port: 'default' }],
    };
    const conflictRun = await seedRun(conflictDef);
    await processor.processJob({
      workspaceId,
      runId: conflictRun.id,
      nodeRunId: (
        await prisma.nodeRun.findUniqueOrThrow({
          where: { runId_nodeId: { runId: conflictRun.id, nodeId: 'start' } },
        })
      ).id,
      dispatchGeneration: 1,
    });
    const actNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: conflictRun.id, nodeId: 'gh_act' } },
    });
    const key = computeLogicalEffectKey({
      runId: conflictRun.id,
      nodeRunId: actNode.id,
      action: 'github:addComment',
    });
    await prisma.effect.create({
      data: {
        workspaceId,
        runId: conflictRun.id,
        nodeRunId: actNode.id,
        logicalEffectKey: key,
        connectorKind: 'github',
        action: 'github:addComment',
        transportMode: 'fixture',
        requestDigest: computeEffectRequestDigest({
          connectorKind: 'github',
          action: 'github:addComment',
          target: { different: true },
        }),
        status: 'CONFIRMED',
      },
    });
    const conflictOut = await processor.processJob({
      workspaceId,
      runId: conflictRun.id,
      nodeRunId: actNode.id,
      dispatchGeneration: 1,
    });
    expect(conflictOut.status).toBe('failed');
    if (conflictOut.status === 'failed') {
      expect(conflictOut.errorCode).toBe('EFFECT_REQUEST_DIGEST_CONFLICT');
    }
  });
});
