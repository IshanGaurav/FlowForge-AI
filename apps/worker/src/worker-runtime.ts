import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import {
  INFRA_SMOKE_QUEUE_NAME,
  type SmokeTestJobPayload,
  type SmokeTestJobResult,
} from '@flowforge/contracts';
import { checkDatabaseHealth, createPrismaClient } from '@flowforge/database';
import { sanitizeErrorMessage, type Logger } from '@flowforge/telemetry';
import type { WorkerConfig } from './config/env';
import { createValkeyConnection } from './redis';
import { processSmokeJob } from './smoke-processor';

export class WorkerRuntime {
  private readonly workerId = `worker-${randomUUID().slice(0, 8)}`;
  private readonly prisma;
  private worker: Worker<SmokeTestJobPayload, SmokeTestJobResult> | undefined;
  private connection: ReturnType<typeof createValkeyConnection> | undefined;

  constructor(
    private readonly config: WorkerConfig,
    private readonly logger: Logger,
  ) {
    this.prisma = createPrismaClient(config.databaseUrl);
  }

  async start(): Promise<void> {
    const dbHealth = await checkDatabaseHealth(this.prisma, 3000);
    if (dbHealth.status !== 'up') {
      throw new Error('Worker cannot start: PostgreSQL is unreachable');
    }

    this.connection = createValkeyConnection(this.config.valkeyUrl);
    const pong = await this.connection.ping();
    if (pong !== 'PONG') {
      throw new Error('Worker cannot start: Valkey PING failed');
    }

    this.worker = new Worker<SmokeTestJobPayload, SmokeTestJobResult>(
      INFRA_SMOKE_QUEUE_NAME,
      async (job) => processSmokeJob(job, this.workerId),
      {
        connection: this.connection,
        concurrency: this.config.concurrency,
      },
    );

    this.worker.on('completed', (job) => {
      this.logger.info(
        { event: 'worker_job_completed', jobId: job.id, queue: INFRA_SMOKE_QUEUE_NAME },
        'Processed infrastructure smoke job',
      );
    });

    this.worker.on('failed', (job, error) => {
      this.logger.warn(
        {
          event: 'worker_job_failed',
          jobId: job?.id,
          queue: INFRA_SMOKE_QUEUE_NAME,
          errorMessage: sanitizeErrorMessage(error),
        },
        'Infrastructure smoke job failed',
      );
    });

    await this.worker.waitUntilReady();

    this.logger.info(
      {
        event: 'worker_started',
        workerId: this.workerId,
        queue: INFRA_SMOKE_QUEUE_NAME,
        concurrency: this.config.concurrency,
        note: 'Phase 2 foundation only; workflow DAG node execution is planned for Phase 4+',
      },
      'FlowForge AI worker runtime is ready',
    );
  }

  async stop(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      this.worker = undefined;
    }

    if (this.connection) {
      this.connection.disconnect();
      this.connection = undefined;
    }

    await this.prisma.$disconnect();

    this.logger.info(
      { event: 'worker_stopped', workerId: this.workerId },
      'FlowForge AI worker stopped cleanly',
    );
  }
}
