import { Worker } from 'bullmq';
import Redis from 'ioredis';
import type { WorkflowNodeJobPayload } from '@flowforge/contracts';
import { createPrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { WorkflowNodeProcessor } from './workflow-processor';

/**
 * Isolated test-only child worker entry for the Phase 4 worker crash recovery experiment.
 *
 * Started via `child_process.fork()` by the experiment harness (NOT exposed as any
 * network or production endpoint). Claims a job durably in PostgreSQL, notifies the
 * parent over Node IPC with `{ type: 'CLAIMED', pid, nodeRunId, fenceToken, attemptNo }`,
 * and intentionally waits so the parent can terminate ONLY this child process PID.
 */
async function main(): Promise<void> {
  const queueName = process.env.FF_CRASH_TEST_QUEUE;
  const databaseUrl = process.env.DATABASE_URL;
  const valkeyUrl = process.env.VALKEY_URL;
  const workerId = process.env.FF_CRASH_TEST_WORKER_ID ?? `crash-child-${process.pid}`;
  const leaseDurationMs = Number(process.env.FF_CRASH_TEST_LEASE_MS ?? '1200');

  if (!queueName || !databaseUrl || !valkeyUrl) {
    throw new Error('Missing required FF_CRASH_TEST_QUEUE / DATABASE_URL / VALKEY_URL env vars');
  }

  const prisma = createPrismaClient(databaseUrl);
  const connection = new Redis(valkeyUrl, { maxRetriesPerRequest: null });
  const logger = createLogger({ service: 'crash-exp-child', level: 'silent' });

  const processor = new WorkflowNodeProcessor({
    prisma,
    logger,
    workerId,
    leaseDurationMs,
    heartbeatIntervalMs: 60_000, // Suppress heartbeat so lease expires deterministically after kill
    maxConcurrencyPerWorkspace: 4,
    maxAttempts: 3,
    onAfterClaim: async (claim) => {
      if (process.send) {
        process.send({
          type: 'CLAIMED',
          pid: process.pid,
          workerId,
          runId: claim.runId,
          nodeRunId: claim.nodeRunId,
          nodeId: claim.nodeId,
          attemptNo: claim.attemptNo,
          fenceToken: claim.fenceToken.toString(),
        });
      }
      // Pause deterministically waiting for parent to SIGKILL this child PID.
      await new Promise<void>(() => {
        // intentionally unresolved
      });
    },
  });

  const worker = new Worker<WorkflowNodeJobPayload>(
    queueName,
    async (job) => processor.processJob(job.data),
    { connection, concurrency: 1 },
  );

  await worker.waitUntilReady();
  if (process.send) {
    process.send({ type: 'READY', pid: process.pid, workerId });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
