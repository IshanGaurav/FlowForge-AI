import { randomUUID } from 'node:crypto';
import { Queue, QueueEvents, Worker } from 'bullmq';
import {
  INFRA_SMOKE_JOB_NAME,
  INFRA_SMOKE_QUEUE_NAME,
  type SmokeTestJobPayload,
  type SmokeTestJobResult,
} from '@flowforge/contracts';
import type { Logger } from '@flowforge/telemetry';
import { createValkeyConnection } from './redis';
import { computeSmokeChecksum, processSmokeJob } from './smoke-processor';

export interface RunQueueSmokeTestOptions {
  valkeyUrl: string;
  queueName?: string;
  message?: string;
  timeoutMs?: number;
  cleanupQueue?: boolean;
  logger?: Logger;
}

export interface QueueSmokeTestOutcome {
  readonly queueName: string;
  readonly jobId: string;
  readonly testId: string;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;
  readonly durationMs: number;
  readonly result: SmokeTestJobResult;
}

/**
 * Executes a real end-to-end BullMQ <-> Valkey smoke test:
 * 1. Connects Queue, QueueEvents, and Worker to Valkey.
 * 2. Enqueues a deterministic job payload.
 * 3. Consumes and processes the job on the BullMQ worker.
 * 4. Verifies completion result and deterministic SHA-256 checksum.
 * 5. Always closes all queue, event, worker, and Redis connections cleanly.
 */
export async function runQueueSmokeTest(
  options: RunQueueSmokeTestOptions,
): Promise<QueueSmokeTestOutcome> {
  const queueName = options.queueName ?? INFRA_SMOKE_QUEUE_NAME;
  const timeoutMs = options.timeoutMs ?? 10000;
  const testId = randomUUID();
  const message = options.message ?? 'flowforge-bullmq-valkey-smoke';
  const workerId = `smoke-worker-${randomUUID().slice(0, 8)}`;
  const startedAt = Date.now();

  const queueConn = createValkeyConnection(options.valkeyUrl);
  const eventsConn = createValkeyConnection(options.valkeyUrl);
  const workerConn = createValkeyConnection(options.valkeyUrl);

  const queue = new Queue<SmokeTestJobPayload, SmokeTestJobResult>(queueName, {
    connection: queueConn,
  });
  const queueEvents = new QueueEvents(queueName, {
    connection: eventsConn,
  });
  const worker = new Worker<SmokeTestJobPayload, SmokeTestJobResult>(
    queueName,
    async (job) => processSmokeJob(job, workerId),
    {
      connection: workerConn,
      concurrency: 1,
    },
  );

  let observedCompletion = false;
  let observedFailure: string | undefined;

  worker.on('completed', (job) => {
    if (job.data.testId === testId) {
      observedCompletion = true;
      options.logger?.info(
        { event: 'smoke_job_completed', queueName, jobId: job.id, testId, workerId },
        'Smoke-test job completed on worker',
      );
    }
  });

  worker.on('failed', (job, error) => {
    if (job?.data.testId === testId) {
      observedFailure = error.message;
      options.logger?.warn(
        {
          event: 'smoke_job_failed',
          queueName,
          jobId: job.id,
          testId,
          errorMessage: error.message,
        },
        'Smoke-test job failed on worker',
      );
    }
  });

  try {
    await Promise.all([worker.waitUntilReady(), queueEvents.waitUntilReady()]);

    const payload: SmokeTestJobPayload = {
      testId,
      message,
      requestedAt: new Date().toISOString(),
    };

    const job = await queue.add(INFRA_SMOKE_JOB_NAME, payload, {
      jobId: `smoke-${testId}`,
      attempts: 1,
      removeOnComplete: { age: 60, count: 100 },
      removeOnFail: { age: 60, count: 100 },
    });

    const result = await job.waitUntilFinished(queueEvents, timeoutMs);
    const expectedChecksum = computeSmokeChecksum(testId, message);

    if (result.checksum !== expectedChecksum) {
      throw new Error('Smoke-test checksum mismatch between producer and worker');
    }

    if (observedFailure) {
      throw new Error(`Smoke-test observed unexpected failure: ${observedFailure}`);
    }

    return {
      queueName,
      jobId: job.id ?? `smoke-${testId}`,
      testId,
      expectedChecksum,
      actualChecksum: result.checksum,
      durationMs: Date.now() - startedAt,
      result,
    };
  } finally {
    if (options.cleanupQueue) {
      try {
        await queue.obliterate({ force: true });
      } catch {
        // Best-effort cleanup for isolated test queues.
      }
    }

    await worker.close();
    await queueEvents.close();
    await queue.close();

    workerConn.disconnect();
    eventsConn.disconnect();
    queueConn.disconnect();

    if (observedCompletion) {
      options.logger?.debug({ event: 'smoke_resources_closed', queueName, testId });
    }
  }
}
