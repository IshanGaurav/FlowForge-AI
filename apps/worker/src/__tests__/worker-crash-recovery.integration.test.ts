import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowNodeJobPayload } from '@flowforge/contracts';
import {
  appendExecutionEvents,
  createPrismaClient,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import { initializeRunGraph } from '@flowforge/engine';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { OutboxDispatcher } from '../../../scheduler/src/services/outbox-dispatcher.service';
import { RecoveryReconciler } from '../../../scheduler/src/services/recovery-reconciler.service';
import { WorkflowNodeProcessor } from '../workflow-processor';

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('Real Child Worker Crash & Lease Recovery Experiment (Phase 4 Part P)', () => {
  const logger = createLogger({ service: 'crash-exp', level: 'silent' });
  const testQueueName = `ff-crash-exp-${randomUUID().slice(0, 8)}`;
  const leaseDurationMs = 1200;

  let prisma: PrismaClient;
  let queueConn: Redis;
  let workerConn: Redis;
  let queue: Queue<WorkflowNodeJobPayload>;
  let workspaceId: string;
  let userId: string;

  beforeAll(async () => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL);
    queueConn = new Redis(process.env.VALKEY_URL!, { maxRetriesPerRequest: null });
    workerConn = new Redis(process.env.VALKEY_URL!, { maxRetriesPerRequest: null });
    queue = new Queue<WorkflowNodeJobPayload>(testQueueName, { connection: queueConn });

    const user = await prisma.user.create({
      data: { email: createTestEmail('crash-exp'), passwordHash: 'DISABLED_TEST_HASH' },
    });
    const workspace = await prisma.workspace.create({
      data: { name: 'Crash Exp WS', slug: `crash-exp-${randomUUID().slice(0, 8)}` },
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
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    queueConn.disconnect();
    workerConn.disconnect();
    await prisma.$disconnect();
  });

  it('recovers durable execution after SIGKILL of real child worker and rejects stale fence completion', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: { description: 'crash test' } },
        { id: 'tx', type: 'transform', config: { fields: { recovered: true } } },
        { id: 'end', type: 'output', config: { label: 'done' } },
      ],
      edges: [
        { from: 'start', to: 'tx', port: 'default' },
        { from: 'tx', to: 'end', port: 'default' },
      ],
    };

    const wf = await prisma.workflow.create({
      data: {
        workspaceId,
        name: 'Crash Recovery Workflow',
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
    await prisma.workflow.update({ where: { id: wf.id }, data: { activeVersionId: ver.id } });

    const graphInit = initializeRunGraph(def);
    const run = await prisma.$transaction(async (tx) => {
      const created = await tx.workflowRun.create({
        data: {
          workspaceId,
          workflowId: wf.id,
          workflowVersionId: ver.id,
          initiatedByUserId: userId,
          triggerType: 'MANUAL',
          input: { exp: 'sigkill' },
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
          dispatchGeneration: 1,
        })),
      });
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
      const triggerNode = await tx.nodeRun.findUniqueOrThrow({
        where: { runId_nodeId: { runId: created.id, nodeId: 'start' } },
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
        { type: 'run.created', payload: { experiment: 'worker-crash-recovery' } },
      ]);
      return created;
    });

    const childEntry = resolve(__dirname, '../../dist/crash-experiment-child.js');
    const child = fork(childEntry, [], {
      env: {
        ...process.env,
        FF_CRASH_TEST_QUEUE: testQueueName,
        FF_CRASH_TEST_WORKER_ID: 'child-worker-1',
        FF_CRASH_TEST_LEASE_MS: String(leaseDurationMs),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    let claimedMsg:
      | { pid: number; workerId: string; nodeRunId: string; fenceToken: string; attemptNo: number }
      | undefined;

    await new Promise<void>((resolveReady, rejectReady) => {
      const timeout = setTimeout(
        () => rejectReady(new Error('Child worker did not claim job within 10s')),
        10_000,
      );
      child.on('message', (msg: unknown) => {
        const m = msg as { type?: string };
        if (m.type === 'READY') {
          const dispatcher = new OutboxDispatcher({
            prisma,
            queue,
            logger,
            queueName: testQueueName,
          });
          void dispatcher.dispatchBatch(10).catch(rejectReady);
        }
        if (m.type === 'CLAIMED') {
          claimedMsg = msg as typeof claimedMsg;
          clearTimeout(timeout);
          resolveReady();
        }
      });
      child.on('error', (err) => {
        clearTimeout(timeout);
        rejectReady(err);
      });
      child.on('exit', (code, signal) => {
        if (!claimedMsg) {
          clearTimeout(timeout);
          rejectReady(new Error(`Child exited early (code=${code}, signal=${signal})`));
        }
      });
    });

    expect(claimedMsg).toBeDefined();
    expect(claimedMsg!.attemptNo).toBe(1);
    expect(claimedMsg!.fenceToken).toBe('1');

    // Step 4: Terminate ONLY the child worker process PID.
    const killStartedAt = Date.now();
    const childExited = new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit());
    });
    child.kill('SIGKILL');
    await childExited;

    // Step 5: Wait for lease expiry using authoritative DB time.
    await wait(leaseDurationMs + 300);

    // Step 6: Scheduler recovers the expired lease, promotes retry, dispatches to survivor worker.
    const reconciler = new RecoveryReconciler({
      prisma,
      queue,
      logger,
      defaultMaxAttempts: 3,
      retryPolicy: {
        maxAttempts: 3,
        baseDelayMs: 0,
        maxDelayMs: 0,
        backoffMultiplier: 1,
        jitterRatio: 0,
        defaultTimeoutMs: 5000,
      },
    });
    const dispatcher = new OutboxDispatcher({ prisma, queue, logger, queueName: testQueueName });
    const survivorProcessor = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: 'survivor-worker-2',
      leaseDurationMs: 5000,
      heartbeatIntervalMs: 1500,
      maxAttempts: 3,
    });
    const survivorWorker = new Worker<WorkflowNodeJobPayload>(
      testQueueName,
      async (job) => survivorProcessor.processJob(job.data),
      { connection: workerConn, concurrency: 2 },
    );
    await survivorWorker.waitUntilReady();

    try {
      const reaped = await reconciler.reapExpiredWorkerLeases(10);
      expect(reaped).toBe(1);

      const deadline = Date.now() + 10_000;
      let finalStatus = 'RUNNING';
      while (Date.now() < deadline) {
        await dispatcher.dispatchBatch(10);
        const r = await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } });
        finalStatus = r.status;
        if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(finalStatus)) {
          break;
        }
        await wait(60);
      }

      const recoveryDurationMs = Date.now() - killStartedAt;
      expect(finalStatus).toBe('SUCCEEDED');

      // Step 7: Verify attempt history preserves attempt #1 LEASE_LOST and attempt #2 SUCCEEDED.
      const startAttempts = await prisma.nodeAttempt.findMany({
        where: { nodeRunId: claimedMsg!.nodeRunId },
        orderBy: { attemptNo: 'asc' },
      });
      expect(startAttempts).toHaveLength(2);
      expect(startAttempts[0]!.status).toBe('LEASE_LOST');
      expect(startAttempts[0]!.fenceToken).toBe(1n);
      expect(startAttempts[0]!.workerId).toBe('child-worker-1');
      expect(startAttempts[1]!.status).toBe('SUCCEEDED');
      expect(startAttempts[1]!.fenceToken).toBe(2n);
      expect(startAttempts[1]!.workerId).toBe('survivor-worker-2');

      // Step 8: Verify a late stale completion using old fenceToken=1n is REJECTED.
      const staleResult = await survivorProcessor.commitFencedResult({
        workspaceId,
        runId: run.id,
        nodeRunId: claimedMsg!.nodeRunId,
        nodeId: 'start',
        attemptNo: 1,
        dispatchGeneration: 1,
        fenceToken: 1n,
        workerId: 'child-worker-1',
        maxAttempts: 3,
        result: { output: { corrupted: true }, activePorts: ['default'] },
      });
      expect(staleResult.status).toBe('stale_rejected');

      console.info(
        JSON.stringify({
          experiment: 'phase4-worker-crash-recovery',
          queue: testQueueName,
          leaseDurationMs,
          killedChildPid: claimedMsg!.pid,
          recoveryDurationMs,
          attempt1: {
            status: startAttempts[0]!.status,
            fenceToken: '1',
            workerId: 'child-worker-1',
          },
          attempt2: {
            status: startAttempts[1]!.status,
            fenceToken: '2',
            workerId: 'survivor-worker-2',
          },
          staleCommitRejected: true,
        }),
      );
    } finally {
      await survivorWorker.close();
    }
  });
});
