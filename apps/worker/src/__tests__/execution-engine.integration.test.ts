import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowNodeJobPayload } from '@flowforge/contracts';
import {
  appendExecutionEvents,
  createPrismaClient,
  lockWorkflowRunForUpdate,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import {
  ExecutionError,
  type NodeExecutorRegistry,
  createDefaultNodeExecutorRegistry,
  initializeRunGraph,
} from '@flowforge/engine';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { OutboxDispatcher } from '../../../scheduler/src/services/outbox-dispatcher.service';
import { RecoveryReconciler } from '../../../scheduler/src/services/recovery-reconciler.service';
import { WorkflowNodeProcessor } from '../workflow-processor';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRunStatus(
  prisma: PrismaClient,
  runId: string,
  expected: readonly string[],
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await prisma.workflowRun.findUnique({
      where: { id: runId },
      select: { status: true },
    });
    if (run && expected.includes(run.status)) {
      return run.status;
    }
    await wait(50);
  }
  const latest = await prisma.workflowRun.findUnique({
    where: { id: runId },
    select: { status: true },
  });
  throw new Error(
    `Timed out waiting for run ${runId} to reach [${expected.join(', ')}]; current=${latest?.status ?? 'missing'}`,
  );
}

describe('Custom Durable Execution Engine, Outbox, Recovery & Cancellation (integration)', () => {
  const logger = createLogger({ service: 'engine-it', level: 'silent' });
  const testQueueName = `ff-test-engine-${randomUUID().slice(0, 8)}`;
  let prisma: PrismaClient;
  let queueConn: Redis;
  let workerConn: Redis;
  let queue: Queue<WorkflowNodeJobPayload>;
  let workspaceId: string;
  let userId: string;

  async function seedRun(definition: WorkflowDefinition, input: Record<string, unknown> = {}) {
    const workflow = await prisma.workflow.create({
      data: {
        workspaceId,
        name: `Test WF ${randomUUID().slice(0, 6)}`,
        draftDefinition: definition as unknown as Prisma.InputJsonValue,
        draftRevision: 1,
        createdByUserId: userId,
      },
    });
    const version = await prisma.workflowVersion.create({
      data: {
        workspaceId,
        workflowId: workflow.id,
        version: 1,
        definition: definition as unknown as Prisma.InputJsonValue,
        digest: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        publishedByUserId: userId,
      },
    });
    await prisma.workflow.update({
      where: { id: workflow.id },
      data: { activeVersionId: version.id },
    });

    const graphInit = initializeRunGraph(definition);
    const run = await prisma.$transaction(async (tx) => {
      const created = await tx.workflowRun.create({
        data: {
          workspaceId,
          workflowId: workflow.id,
          workflowVersionId: version.id,
          initiatedByUserId: userId,
          triggerType: 'MANUAL',
          input: input as Prisma.InputJsonValue,
          status: 'QUEUED',
        },
      });
      await tx.nodeRun.createMany({
        data: graphInit.nodes.map((n) => ({
          workspaceId,
          runId: created.id,
          nodeId: n.nodeId,
          nodeType: n.nodeType,
          status: n.status,
          dispatchGeneration: n.dispatchGeneration,
        })),
      });
      if (graphInit.edges.length > 0) {
        await tx.edgeRun.createMany({
          data: graphInit.edges.map((e) => ({
            workspaceId,
            runId: created.id,
            fromNodeId: e.fromNodeId,
            toNodeId: e.toNodeId,
            port: e.port,
            state: e.state,
          })),
        });
      }
      const triggerNode = await tx.nodeRun.findUniqueOrThrow({
        where: { runId_nodeId: { runId: created.id, nodeId: graphInit.triggerNodeId } },
      });
      await tx.outbox.create({
        data: {
          workspaceId,
          runId: created.id,
          nodeRunId: triggerNode.id,
          kind: 'DISPATCH_NODE',
          dispatchGeneration: 1,
          status: 'PENDING',
        },
      });
      await appendExecutionEvents(tx, workspaceId, created.id, [
        { type: 'run.created', payload: { workflowId: workflow.id } },
        { type: 'node.ready', payload: { nodeId: triggerNode.nodeId, nodeRunId: triggerNode.id } },
      ]);
      return created;
    });

    return { workflow, version, run };
  }

  async function driveUntilTerminal(
    runId: string,
    options: {
      registry?: NodeExecutorRegistry;
      leaseDurationMs?: number;
      maxAttempts?: number;
      baseBackoffMs?: number;
    } = {},
  ): Promise<string> {
    const dispatcher = new OutboxDispatcher({
      prisma,
      queue,
      logger,
      queueName: testQueueName,
      batchSize: 20,
    });
    const reconciler = new RecoveryReconciler({
      prisma,
      queue,
      logger,
      defaultMaxAttempts: options.maxAttempts ?? 3,
      retryPolicy: {
        maxAttempts: options.maxAttempts ?? 3,
        baseDelayMs: options.baseBackoffMs ?? 100,
        maxDelayMs: 500,
        backoffMultiplier: 2,
        jitterRatio: 0,
        defaultTimeoutMs: 5000,
      },
    });
    const processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      registry: options.registry,
      leaseDurationMs: options.leaseDurationMs ?? 5000,
      heartbeatIntervalMs: 1500,
      maxConcurrencyPerWorkspace: 4,
      maxAttempts: options.maxAttempts ?? 3,
      retryPolicy: {
        maxAttempts: options.maxAttempts ?? 3,
        baseDelayMs: options.baseBackoffMs ?? 100,
        maxDelayMs: 500,
        backoffMultiplier: 2,
        jitterRatio: 0,
        defaultTimeoutMs: 5000,
      },
    });

    const worker = new Worker<WorkflowNodeJobPayload>(
      testQueueName,
      async (job) => processor.processJob(job.data),
      { connection: workerConn, concurrency: 4 },
    );
    await worker.waitUntilReady();

    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await reconciler.reapExpiredOutboxClaims(20);
        await reconciler.reapExpiredWorkerLeases(20);
        await reconciler.promoteDueRetries(20);
        await dispatcher.dispatchBatch(20);

        const run = await prisma.workflowRun.findUnique({
          where: { id: runId },
          select: { status: true },
        });
        if (run && ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status)) {
          return run.status;
        }
        await wait(60);
      }
      throw new Error(`Timed out driving run ${runId} to terminal status`);
    } finally {
      await worker.close();
    }
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL);
    queueConn = new Redis(process.env.VALKEY_URL!, { maxRetriesPerRequest: null });
    workerConn = new Redis(process.env.VALKEY_URL!, { maxRetriesPerRequest: null });
    queue = new Queue<WorkflowNodeJobPayload>(testQueueName, { connection: queueConn });

    const user = await prisma.user.create({
      data: {
        email: createTestEmail('engine-it'),
        passwordHash: 'DISABLED_TEST_HASH',
      },
    });
    const workspace = await prisma.workspace.create({
      data: {
        name: 'Engine Test Workspace',
        slug: `eng-it-${randomUUID().slice(0, 8)}`,
      },
    });
    await prisma.membership.create({
      data: { workspaceId: workspace.id, userId: user.id, role: 'OWNER' },
    });
    userId = user.id;
    workspaceId = workspace.id;
  });

  afterAll(async () => {
    await prisma.workflowRun.deleteMany({ where: { workspaceId } });
    await prisma.workflow.updateMany({ where: { workspaceId }, data: { activeVersionId: null } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    // Clean up ONLY our isolated test queue — never FLUSHALL!
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    queueConn.disconnect();
    workerConn.disconnect();
    await prisma.$disconnect();
  });

  it('executes conditional fork, skips inactive branch, and joins deterministically', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'cond',
          type: 'condition',
          config: { field: 'input.priority', operator: 'equals', value: 'high' },
        },
        { id: 'high_branch', type: 'transform', config: { fields: { route: 'escalate' } } },
        { id: 'low_branch', type: 'transform', config: { fields: { route: 'standard' } } },
        { id: 'merge', type: 'join', config: { strategy: 'waitForAllActive' } },
        { id: 'end', type: 'output', config: { label: 'final' } },
      ],
      edges: [
        { from: 'start', to: 'cond', port: 'default' },
        { from: 'cond', to: 'high_branch', port: 'true' },
        { from: 'cond', to: 'low_branch', port: 'false' },
        { from: 'high_branch', to: 'merge', port: 'default' },
        { from: 'low_branch', to: 'merge', port: 'default' },
        { from: 'merge', to: 'end', port: 'default' },
      ],
    };

    const { run } = await seedRun(def, { priority: 'high' });
    const status = await driveUntilTerminal(run.id);
    expect(status).toBe('SUCCEEDED');

    const nodes = await prisma.nodeRun.findMany({ where: { runId: run.id } });
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    expect(byId.get('high_branch')?.status).toBe('SUCCEEDED');
    expect(byId.get('low_branch')?.status).toBe('SKIPPED');
    expect(byId.get('merge')?.status).toBe('SUCCEEDED');
    expect((byId.get('merge')?.output as Record<string, unknown>)?.merged).toEqual({
      route: 'escalate',
    });
    expect(byId.get('end')?.status).toBe('SUCCEEDED');
  });

  it('prevents concurrent duplicate worker claims and rejects stale dispatch generations', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [{ from: 'start', to: 'end', port: 'default' }],
    };

    const { run } = await seedRun(def, { test: 'race' });
    const startNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'start' } },
    });

    const p1 = new WorkflowNodeProcessor({ prisma, logger, workerId: 'w-race-1' });
    const p2 = new WorkflowNodeProcessor({ prisma, logger, workerId: 'w-race-2' });

    const payload: WorkflowNodeJobPayload = {
      workspaceId,
      runId: run.id,
      nodeRunId: startNode.id,
      dispatchGeneration: 1,
    };

    // Stale generation payload is rejected cleanly.
    const staleRes = await p1.processJob({ ...payload, dispatchGeneration: 99 });
    expect(staleRes).toEqual({ status: 'skipped', reason: 'stale_generation' });

    // Two concurrent deliveries of the exact same generation -> strictly 1 attempt created.
    const [r1, r2] = await Promise.all([p1.processJob(payload), p2.processJob(payload)]);
    const outcomes = [r1.status, r2.status].sort();
    expect(outcomes).toEqual(['completed', 'skipped']);

    const attempts = await prisma.nodeAttempt.findMany({ where: { nodeRunId: startNode.id } });
    expect(attempts).toHaveLength(1);
  });

  it('retries transient errors via PostgreSQL and fails run when retry budget is exhausted', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'flaky', type: 'transform', config: { fields: { x: 1 }, maxRetries: 1 } },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'flaky', port: 'default' },
        { from: 'flaky', to: 'end', port: 'default' },
      ],
    };

    // Case 1: fails once transiently, succeeds on attempt 2.
    let callCount = 0;
    const flakyRegistry = createDefaultNodeExecutorRegistry().register({
      kind: 'transform',
      async execute() {
        callCount += 1;
        if (callCount === 1) {
          throw new ExecutionError('TRANSIENT', 'TEMP_GLITCH', 'Transient hiccup');
        }
        return { output: { recovered: true }, activePorts: ['default'] };
      },
    });
    const run1 = await seedRun(def);
    const status1 = await driveUntilTerminal(run1.run.id, {
      registry: flakyRegistry,
      baseBackoffMs: 50,
    });
    expect(status1).toBe('SUCCEEDED');
    const flakyAttempts = await prisma.nodeAttempt.findMany({
      where: { runId: run1.run.id, nodeRun: { nodeId: 'flaky' } },
      orderBy: { attemptNo: 'asc' },
    });
    expect(flakyAttempts.map((a) => a.status)).toEqual(['FAILED', 'SUCCEEDED']);

    // Case 2: always fails transiently -> exhausts budget (maxRetries: 1 => 2 attempts), cancels `end`.
    const alwaysFailRegistry = createDefaultNodeExecutorRegistry().register({
      kind: 'transform',
      async execute() {
        throw new ExecutionError('TRANSIENT', 'DOWN', 'Still down');
      },
    });
    const run2 = await seedRun(def);
    const status2 = await driveUntilTerminal(run2.run.id, {
      registry: alwaysFailRegistry,
      baseBackoffMs: 50,
    });
    expect(status2).toBe('FAILED');
    const endNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run2.run.id, nodeId: 'end' } },
    });
    expect(endNode.status).toBe('CANCELLED');
  });

  it('recovers lost queue jobs via reconciliation and rejects late completions on cancelled runs', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [{ from: 'start', to: 'end', port: 'default' }],
    };

    // 1. Dispatcher claim-expiry & queue-loss reconciliation test.
    const { run } = await seedRun(def);
    const startNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'start' } },
    });

    // Simulate outbox dispatched long ago, then job missing from queue (isolated test queue only!).
    await prisma.outbox.updateMany({
      where: { nodeRunId: startNode.id, dispatchGeneration: 1 },
      data: {
        status: 'DISPATCHED',
        dispatchedAt: new Date(Date.now() - 60_000),
      },
    });

    const reconciler = new RecoveryReconciler({
      prisma,
      queue,
      logger,
      reconcileGraceMs: 1000,
    });
    const redispatched = await reconciler.reconcileStaleReadyNodes(20);
    expect(redispatched).toBeGreaterThanOrEqual(1);

    const updatedStart = await prisma.nodeRun.findUniqueOrThrow({ where: { id: startNode.id } });
    expect(updatedStart.dispatchGeneration).toBe(2);

    const finalStatus = await driveUntilTerminal(run.id);
    expect(finalStatus).toBe('SUCCEEDED');

    // 2. Concurrent dispatchers claim disjoint outbox records (no overlap).
    const rA = await seedRun(def);
    const rB = await seedRun(def);
    const d1 = new OutboxDispatcher({ prisma, queue, logger, dispatcherId: 'd1', batchSize: 1 });
    const d2 = new OutboxDispatcher({ prisma, queue, logger, dispatcherId: 'd2', batchSize: 1 });
    const [c1, c2] = await Promise.all([d1.claimBatch(1), d2.claimBatch(1)]);
    const claimedIds = [...c1, ...c2].map((r) => r.id);
    expect(new Set(claimedIds).size).toBe(claimedIds.length);
    // Clean up pending claims so they don't interfere.
    await prisma.outbox.updateMany({
      where: { runId: { in: [rA.run.id, rB.run.id] } },
      data: { status: 'DISPATCHED', dispatchedAt: new Date() },
    });

    // 3. Stale completion rejected after cooperative cancellation.
    const cancelRun = await seedRun(def);
    const cStart = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: cancelRun.run.id, nodeId: 'start' } },
    });
    const workerProc = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: 'w-cancel',
      onAfterClaim: async () => {
        await prisma.workflowRun.update({
          where: { id: cancelRun.run.id },
          data: {
            status: 'CANCEL_REQUESTED',
            stopReason: 'USER_CANCELLED',
            cancelRequestedAt: new Date(),
          },
        });
      },
    });
    const cancelOutcome = await workerProc.processJob({
      workspaceId,
      runId: cancelRun.run.id,
      nodeRunId: cStart.id,
      dispatchGeneration: 1,
    });
    expect(cancelOutcome.status).toBe('cancelled');
    const cancelledRunStatus = await waitForRunStatus(
      prisma,
      cancelRun.run.id,
      ['CANCELLED'],
      2000,
    );
    expect(cancelledRunStatus).toBe('CANCELLED');

    // Attempt stale completion with old fence token -> rejected!
    const staleCommit = await workerProc.commitFencedResult({
      workspaceId,
      runId: cancelRun.run.id,
      nodeRunId: cStart.id,
      nodeId: 'start',
      attemptNo: 1,
      dispatchGeneration: 1,
      fenceToken: 1n,
      workerId: 'w-cancel',
      maxAttempts: 3,
      result: { output: { hacked: true }, activePorts: ['default'] },
    });
    expect(staleCommit.status).toBe('stale_rejected');
  });

  it('preserves pending outbox work when Valkey is unavailable and dispatches once restored', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [{ from: 'start', to: 'end', port: 'default' }],
    };

    const { run } = await seedRun(def);
    const brokenQueue = {
      add: async () => {
        throw new Error('Valkey connection refused (simulated outage)');
      },
    } as unknown as Queue<WorkflowNodeJobPayload>;

    const offlineDispatcher = new OutboxDispatcher({
      prisma,
      queue: brokenQueue,
      logger,
      queueName: testQueueName,
      baseBackoffMs: 100,
    });
    const res = await offlineDispatcher.dispatchBatch(10);
    expect(res.deferred).toBeGreaterThanOrEqual(1);

    const outboxRow = await prisma.outbox.findFirstOrThrow({ where: { runId: run.id } });
    expect(outboxRow.status).toBe('PENDING');
    expect(outboxRow.lastError).toContain('Valkey');

    // Fast-forward available_at so recovery proceeds immediately without sleeping long.
    await prisma.outbox.update({
      where: { id: outboxRow.id },
      data: { availableAt: new Date(Date.now() - 1000) },
    });

    const finalStatus = await driveUntilTerminal(run.id);
    expect(finalStatus).toBe('SUCCEEDED');
  });

  it('executes parallel fan-out branches and joins deterministically once all predecessors succeed', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'branch_a', type: 'transform', config: { fields: { fromA: 'alpha' } } },
        { id: 'branch_b', type: 'transform', config: { fields: { fromB: 'beta' } } },
        { id: 'merge', type: 'join', config: { strategy: 'waitForAllActive' } },
        { id: 'end', type: 'output', config: { label: 'joined' } },
      ],
      edges: [
        { from: 'start', to: 'branch_a', port: 'default' },
        { from: 'start', to: 'branch_b', port: 'default' },
        { from: 'branch_a', to: 'merge', port: 'default' },
        { from: 'branch_b', to: 'merge', port: 'default' },
        { from: 'merge', to: 'end', port: 'default' },
      ],
    };

    const { run } = await seedRun(def);
    const status = await driveUntilTerminal(run.id);
    expect(status).toBe('SUCCEEDED');

    const nodes = await prisma.nodeRun.findMany({ where: { runId: run.id } });
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    expect(byId.get('branch_a')?.status).toBe('SUCCEEDED');
    expect(byId.get('branch_b')?.status).toBe('SUCCEEDED');
    expect(byId.get('merge')?.status).toBe('SUCCEEDED');
    expect((byId.get('merge')?.output as Record<string, unknown>)?.activeBranches).toEqual([
      'branch_a',
      'branch_b',
    ]);
    expect((byId.get('merge')?.output as Record<string, unknown>)?.merged).toEqual({
      fromA: 'alpha',
      fromB: 'beta',
    });
  });

  it('recovers safely when dispatcher crashes after enqueue before ack with strictly one attempt', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [{ from: 'start', to: 'end', port: 'default' }],
    };

    const { run } = await seedRun(def);
    const crashingDispatcher = new OutboxDispatcher({
      prisma,
      queue,
      logger,
      dispatcherId: 'crash-disp-1',
      queueName: testQueueName,
      claimTtlMs: 1000,
      onAfterEnqueue: async (record) => {
        // Simulate dispatcher crash after enqueue and claim expiry before DISPATCHED ack.
        await prisma.$executeRaw`
          UPDATE "outbox"
          SET "claim_until" = NOW() - INTERVAL '5 seconds'
          WHERE "id" = ${record.id}::uuid
        `;
      },
    });

    const summary = await crashingDispatcher.dispatchBatch(10);
    expect(summary.claimLost).toBeGreaterThanOrEqual(1);

    const reconciler = new RecoveryReconciler({ prisma, queue, logger });
    const reaped = await reconciler.reapExpiredOutboxClaims(10);
    expect(reaped).toBeGreaterThanOrEqual(1);

    const finalStatus = await driveUntilTerminal(run.id);
    expect(finalStatus).toBe('SUCCEEDED');

    const startAttempts = await prisma.nodeAttempt.findMany({
      where: { runId: run.id, nodeRun: { nodeId: 'start' } },
    });
    expect(startAttempts).toHaveLength(1);
    expect(startAttempts[0]!.status).toBe('SUCCEEDED');
  });

  it('handles cancel before execution begins, duplicate cancel, and cancel between nodes', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'next', type: 'transform', config: { fields: { step: 2 } } },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'next', port: 'default' },
        { from: 'next', to: 'end', port: 'default' },
      ],
    };

    // 1. Cancel before execution begins (QUEUED -> CANCELLED)
    const beforeRun = await seedRun(def);
    await prisma.workflowRun.update({
      where: { id: beforeRun.run.id },
      data: {
        status: 'CANCEL_REQUESTED',
        stopReason: 'USER_CANCELLED',
        cancelRequestedAt: new Date(),
      },
    });
    const bStart = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: beforeRun.run.id, nodeId: 'start' } },
    });
    const proc = new WorkflowNodeProcessor({ prisma, logger, workerId: 'w-cancel-seq' });
    const preClaimOutcome = await proc.processJob({
      workspaceId,
      runId: beforeRun.run.id,
      nodeRunId: bStart.id,
      dispatchGeneration: 1,
    });
    expect(preClaimOutcome.status).toBe('cancelled');
    const bStartAfter = await prisma.nodeRun.findUniqueOrThrow({ where: { id: bStart.id } });
    expect(bStartAfter.status).toBe('CANCELLED');
    expect(bStartAfter.attemptCount).toBe(0);

    // 2. Cancel between nodes (start succeeds, next is cancelled before running)
    const betweenRun = await seedRun(def);
    const btStart = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: betweenRun.run.id, nodeId: 'start' } },
    });
    const startOutcome = await proc.processJob({
      workspaceId,
      runId: betweenRun.run.id,
      nodeRunId: btStart.id,
      dispatchGeneration: 1,
    });
    expect(startOutcome.status).toBe('completed');

    // Request cancellation before `next` is claimed.
    await prisma.workflowRun.update({
      where: { id: betweenRun.run.id },
      data: {
        status: 'CANCEL_REQUESTED',
        stopReason: 'USER_CANCELLED',
        cancelRequestedAt: new Date(),
      },
    });
    const btNext = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: betweenRun.run.id, nodeId: 'next' } },
    });
    const nextOutcome = await proc.processJob({
      workspaceId,
      runId: betweenRun.run.id,
      nodeRunId: btNext.id,
      dispatchGeneration: 1,
    });
    expect(nextOutcome.status).toBe('cancelled');
    const btNextAfter = await prisma.nodeRun.findUniqueOrThrow({ where: { id: btNext.id } });
    expect(btNextAfter.status).toBe('CANCELLED');
    expect(btNextAfter.attemptCount).toBe(0);
  });

  it('rejects expired worker completion BEFORE reassignment or scheduler lease recovery', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [{ from: 'start', to: 'end', port: 'default' }],
    };

    const { run } = await seedRun(def, { scenario: 'expired-before-reap' });
    const startNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'start' } },
    });

    const slowLeaseExpiryMs = 500;
    const slowRegistry = createDefaultNodeExecutorRegistry().register({
      kind: 'manualTrigger',
      async execute() {
        // Pause longer than the lease duration so PostgreSQL NOW() passes lease_until
        // while no other worker has claimed the node and scheduler reaper has NOT run yet.
        await wait(slowLeaseExpiryMs + 250);
        return { output: { late: true }, activePorts: ['default'] };
      },
    });

    const expiredWorker = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: 'w-expired',
      registry: slowRegistry,
      leaseDurationMs: slowLeaseExpiryMs,
      heartbeatIntervalMs: 60_000, // disable heartbeat so lease actually expires
      maxAttempts: 3,
    });

    const processOutcome = await expiredWorker.processJob({
      workspaceId,
      runId: run.id,
      nodeRunId: startNode.id,
      dispatchGeneration: 1,
    });
    expect(processOutcome.status).toBe('stale_rejected');

    // Confirm node is STILL RUNNING under w-expired with fenceToken=1 (no reaper ran yet).
    const afterLateProcess = await prisma.nodeRun.findUniqueOrThrow({
      where: { id: startNode.id },
    });
    expect(afterLateProcess.status).toBe('RUNNING');
    expect(afterLateProcess.leaseOwner).toBe('w-expired');
    expect(afterLateProcess.fenceToken).toBe(1n);
    expect(afterLateProcess.output).toBeNull();

    // Confirm BOTH direct success AND direct failure commits are rejected while lease is expired.
    const rejectedSuccess = await expiredWorker.commitFencedResult({
      workspaceId,
      runId: run.id,
      nodeRunId: startNode.id,
      nodeId: 'start',
      attemptNo: 1,
      dispatchGeneration: 1,
      fenceToken: 1n,
      workerId: 'w-expired',
      maxAttempts: 3,
      result: { output: { forgedSuccess: true }, activePorts: ['default'] },
    });
    expect(rejectedSuccess.status).toBe('stale_rejected');

    const rejectedFailure = await expiredWorker.commitFencedResult({
      workspaceId,
      runId: run.id,
      nodeRunId: startNode.id,
      nodeId: 'start',
      attemptNo: 1,
      dispatchGeneration: 1,
      fenceToken: 1n,
      workerId: 'w-expired',
      maxAttempts: 3,
      error: new ExecutionError('PERMANENT', 'FORGED_FAIL', 'Should be rejected'),
    });
    expect(rejectedFailure.status).toBe('stale_rejected');

    // Confirm dispatch generation mismatch is also rejected even if fence/owner match.
    const rejectedGen = await expiredWorker.commitFencedResult({
      workspaceId,
      runId: run.id,
      nodeRunId: startNode.id,
      nodeId: 'start',
      attemptNo: 1,
      dispatchGeneration: 99,
      fenceToken: 1n,
      workerId: 'w-expired',
      maxAttempts: 3,
      result: { output: { wrongGen: true }, activePorts: ['default'] },
    });
    expect(rejectedGen.status).toBe('stale_rejected');

    const runUnchanged = await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(runUnchanged.status).toBe('RUNNING');
    expect(runUnchanged.stopReason).toBeNull();
    const endNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'end' } },
    });
    expect(endNode.status).toBe('PENDING');

    // Now let scheduler reap the expired lease and recover cleanly.
    const reconciler = new RecoveryReconciler({
      prisma,
      queue,
      logger,
      retryPolicy: {
        maxAttempts: 3,
        baseDelayMs: 0,
        maxDelayMs: 0,
        backoffMultiplier: 1,
        jitterRatio: 0,
        defaultTimeoutMs: 5000,
      },
    });
    const reaped = await reconciler.reapExpiredWorkerLeases(10);
    expect(reaped).toBe(1);

    const recoveredStatus = await driveUntilTerminal(run.id);
    expect(recoveredStatus).toBe('SUCCEEDED');
  });

  it('enforces WORKER_MAX_CONCURRENCY_PER_WORKSPACE across concurrent workers and runs, then executes deferred work', async () => {
    const concUser = await prisma.user.create({
      data: { email: createTestEmail('ws-conc'), passwordHash: 'DISABLED_TEST_HASH' },
    });
    const concWorkspace = await prisma.workspace.create({
      data: { name: 'Concurrency Limit WS', slug: `ws-conc-${randomUUID().slice(0, 8)}` },
    });
    await prisma.membership.create({
      data: { workspaceId: concWorkspace.id, userId: concUser.id, role: 'OWNER' },
    });

    const seedIsolatedRun = async (def: WorkflowDefinition) => {
      const wf = await prisma.workflow.create({
        data: {
          workspaceId: concWorkspace.id,
          name: `Conc WF ${randomUUID().slice(0, 6)}`,
          draftDefinition: def as unknown as Prisma.InputJsonValue,
          draftRevision: 1,
          createdByUserId: concUser.id,
        },
      });
      const ver = await prisma.workflowVersion.create({
        data: {
          workspaceId: concWorkspace.id,
          workflowId: wf.id,
          version: 1,
          definition: def as unknown as Prisma.InputJsonValue,
          digest: randomUUID().replace(/-/g, '').padEnd(64, '0'),
          publishedByUserId: concUser.id,
        },
      });
      await prisma.workflow.update({ where: { id: wf.id }, data: { activeVersionId: ver.id } });

      const init = initializeRunGraph(def);
      return prisma.$transaction(async (tx) => {
        const created = await tx.workflowRun.create({
          data: {
            workspaceId: concWorkspace.id,
            workflowId: wf.id,
            workflowVersionId: ver.id,
            initiatedByUserId: concUser.id,
            triggerType: 'MANUAL',
            input: {},
            status: 'QUEUED',
          },
        });
        await tx.nodeRun.createMany({
          data: init.nodes.map((n) => ({
            workspaceId: concWorkspace.id,
            runId: created.id,
            nodeId: n.nodeId,
            nodeType: n.nodeType,
            status: n.status,
            dispatchGeneration: n.dispatchGeneration,
          })),
        });
        await tx.edgeRun.createMany({
          data: init.edges.map((e) => ({
            workspaceId: concWorkspace.id,
            runId: created.id,
            fromNodeId: e.fromNodeId,
            toNodeId: e.toNodeId,
            port: e.port,
            state: e.state,
          })),
        });
        const triggerNode = await tx.nodeRun.findUniqueOrThrow({
          where: { runId_nodeId: { runId: created.id, nodeId: init.triggerNodeId } },
        });
        await tx.outbox.create({
          data: {
            workspaceId: concWorkspace.id,
            runId: created.id,
            nodeRunId: triggerNode.id,
            kind: 'DISPATCH_NODE',
            dispatchGeneration: 1,
            status: 'PENDING',
          },
        });
        return { run: created, triggerNodeId: triggerNode.id };
      });
    };

    try {
      const def: WorkflowDefinition = {
        schemaVersion: 1,
        nodes: [
          { id: 'start', type: 'manualTrigger', config: {} },
          { id: 'end', type: 'output', config: {} },
        ],
        edges: [{ from: 'start', to: 'end', port: 'default' }],
      };

      const r1 = await seedIsolatedRun(def);
      const r2 = await seedIsolatedRun(def);
      const r3 = await seedIsolatedRun(def);

      let inFlight = 0;
      let maxObservedInFlight = 0;
      const instrumentedRegistry = createDefaultNodeExecutorRegistry().register({
        kind: 'manualTrigger',
        async execute() {
          inFlight += 1;
          maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
          try {
            await wait(250);
            return { output: { ok: true }, activePorts: ['default'] };
          } finally {
            inFlight -= 1;
          }
        },
      });

      const makeWorker = (id: string) =>
        new WorkflowNodeProcessor({
          prisma,
          logger,
          workerId: id,
          registry: instrumentedRegistry,
          maxConcurrencyPerWorkspace: 1,
          leaseDurationMs: 5000,
          heartbeatIntervalMs: 1500,
        });

      const w1 = makeWorker('w-conc-1');
      const w2 = makeWorker('w-conc-2');
      const w3 = makeWorker('w-conc-3');

      const outcomes = await Promise.all([
        w1.processJob({
          workspaceId: concWorkspace.id,
          runId: r1.run.id,
          nodeRunId: r1.triggerNodeId,
          dispatchGeneration: 1,
        }),
        w2.processJob({
          workspaceId: concWorkspace.id,
          runId: r2.run.id,
          nodeRunId: r2.triggerNodeId,
          dispatchGeneration: 1,
        }),
        w3.processJob({
          workspaceId: concWorkspace.id,
          runId: r3.run.id,
          nodeRunId: r3.triggerNodeId,
          dispatchGeneration: 1,
        }),
      ]);

      expect(maxObservedInFlight).toBe(1);
      expect(outcomes.filter((o) => o.status === 'completed')).toHaveLength(1);
      expect(
        outcomes.filter(
          (o) => o.status === 'deferred' && o.reason === 'workspace_concurrency_limit',
        ),
      ).toHaveLength(2);

      // Deferred nodes MUST stay in RETRY_WAIT with attemptCount = 0 (no retry budget consumed).
      const deferredNodes = await prisma.nodeRun.findMany({
        where: {
          workspaceId: concWorkspace.id,
          nodeId: 'start',
          status: 'RETRY_WAIT',
        },
      });
      expect(deferredNodes).toHaveLength(2);
      expect(deferredNodes.every((n) => n.attemptCount === 0)).toBe(true);

      // Verify eventual execution of all deferred runs once promoted by the scheduler.
      await wait(300);
      const reconciler = new RecoveryReconciler({ prisma, queue, logger });
      const dispatcher = new OutboxDispatcher({
        prisma,
        queue,
        logger,
        queueName: testQueueName,
      });
      const runnerProc = new WorkflowNodeProcessor({
        prisma,
        logger,
        workerId: 'w-conc-drain',
        maxConcurrencyPerWorkspace: 1,
        leaseDurationMs: 5000,
      });
      const drainWorker = new Worker<WorkflowNodeJobPayload>(
        testQueueName,
        async (job) => runnerProc.processJob(job.data),
        { connection: workerConn, concurrency: 2 },
      );
      await drainWorker.waitUntilReady();

      try {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          await reconciler.promoteDueRetries(20);
          await dispatcher.dispatchBatch(20);
          const finishedCount = await prisma.workflowRun.count({
            where: {
              id: { in: [r1.run.id, r2.run.id, r3.run.id] },
              status: 'SUCCEEDED',
            },
          });
          if (finishedCount === 3) {
            break;
          }
          await wait(60);
        }

        const statuses = await prisma.workflowRun.findMany({
          where: { id: { in: [r1.run.id, r2.run.id, r3.run.id] } },
          select: { status: true },
        });
        expect(statuses.map((s) => s.status)).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED']);
      } finally {
        await drainWorker.close();
      }
    } finally {
      await prisma.workflowRun.deleteMany({ where: { workspaceId: concWorkspace.id } });
      await prisma.workflow.updateMany({
        where: { workspaceId: concWorkspace.id },
        data: { activeVersionId: null },
      });
      await prisma.workspace.deleteMany({ where: { id: concWorkspace.id } });
      await prisma.user.deleteMany({ where: { id: concUser.id } });
    }
  });

  it('serializes concurrent cancellation and completion races cleanly under workflow_runs row lock', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [{ from: 'start', to: 'end', port: 'default' }],
    };

    const { run } = await seedRun(def, { race: 'cancel-vs-complete' });
    const startNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'start' } },
    });

    // Claim `start` into RUNNING state with fenceToken=1, valid lease.
    await prisma.$transaction(async (tx) => {
      await tx.workflowRun.update({
        where: { id: run.id },
        data: { status: 'RUNNING', startedAt: new Date() },
      });
      await tx.nodeRun.update({
        where: { id: startNode.id },
        data: {
          status: 'RUNNING',
          attemptCount: 1,
          fenceToken: 1n,
          leaseOwner: 'w-cancel-race',
          leaseUntil: new Date(Date.now() + 10_000),
          startedAt: new Date(),
        },
      });
      await tx.nodeAttempt.create({
        data: {
          workspaceId,
          runId: run.id,
          nodeRunId: startNode.id,
          attemptNo: 1,
          dispatchGeneration: 1,
          fenceToken: 1n,
          workerId: 'w-cancel-race',
          status: 'RUNNING',
        },
      });
    });

    const proc = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: 'w-cancel-race',
      leaseDurationMs: 10_000,
    });

    // Fire cooperative cancel transaction and fenced completion transaction concurrently.
    const cancelRace = prisma.$transaction(async (tx) => {
      await lockWorkflowRunForUpdate(tx, workspaceId, run.id);
      const current = await tx.workflowRun.findUniqueOrThrow({ where: { id: run.id } });
      if (
        current.status === 'SUCCEEDED' ||
        current.status === 'FAILED' ||
        current.status === 'CANCELLED'
      ) {
        return { cancelOutcome: 'already_terminal', status: current.status };
      }
      await tx.workflowRun.update({
        where: { id: run.id },
        data: {
          status: 'CANCEL_REQUESTED',
          stopReason: 'USER_CANCELLED',
          cancelRequestedAt: new Date(),
        },
      });
      return { cancelOutcome: 'cancel_requested', status: 'CANCEL_REQUESTED' };
    });

    const commitRace = proc.commitFencedResult({
      workspaceId,
      runId: run.id,
      nodeRunId: startNode.id,
      nodeId: 'start',
      attemptNo: 1,
      dispatchGeneration: 1,
      fenceToken: 1n,
      workerId: 'w-cancel-race',
      maxAttempts: 3,
      result: { output: { done: true }, activePorts: ['default'] },
    });

    const [cancelRes, commitRes] = await Promise.all([cancelRace, commitRace]);
    const finalRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } });
    const finalStart = await prisma.nodeRun.findUniqueOrThrow({ where: { id: startNode.id } });

    if (commitRes.status === 'cancelled') {
      // Cancel won the row lock first: completion MUST observe CANCEL_REQUESTED and cancel.
      expect(cancelRes.cancelOutcome).toBe('cancel_requested');
      expect(finalStart.status).toBe('CANCELLED');
      expect(finalRun.stopReason).toBe('USER_CANCELLED');
    } else {
      // Completion of `start` won the row lock first: `start` succeeds, and because `end`
      // is still non-terminal, cooperative cancel records CANCEL_REQUESTED / USER_CANCELLED.
      expect(commitRes.status).toBe('completed');
      expect(finalStart.status).toBe('SUCCEEDED');
      expect(finalRun.status).toBe('CANCEL_REQUESTED');
      expect(finalRun.stopReason).toBe('USER_CANCELLED');
    }
  });
});
