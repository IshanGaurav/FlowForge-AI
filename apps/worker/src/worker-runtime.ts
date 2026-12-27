import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import {
  INFRA_SMOKE_QUEUE_NAME,
  WORKFLOW_EXECUTION_QUEUE_NAME,
  type SmokeTestJobPayload,
  type SmokeTestJobResult,
  type WorkflowNodeJobPayload,
} from '@flowforge/contracts';
import {
  CredentialCipher,
  ValkeyConnectorQuota,
  createDefaultConnectorRegistry,
} from '@flowforge/connectors';
import { checkDatabaseHealth, createPrismaClient } from '@flowforge/database';
import { sanitizeErrorMessage, type FlowForgeMetrics, type Logger } from '@flowforge/telemetry';
import type { WorkerConfig } from './config/env';
import { createValkeyConnection } from './redis';
import { processSmokeJob } from './smoke-processor';
import { WorkflowNodeProcessor, type ProcessJobOutcome } from './workflow-processor';

export class WorkerRuntime {
  private readonly workerId: string;
  private readonly prisma;
  private smokeWorker: Worker<SmokeTestJobPayload, SmokeTestJobResult> | undefined;
  private workflowWorker: Worker<WorkflowNodeJobPayload, ProcessJobOutcome> | undefined;
  private smokeConnection: ReturnType<typeof createValkeyConnection> | undefined;
  private workflowConnection: ReturnType<typeof createValkeyConnection> | undefined;
  private quotaConnection: ReturnType<typeof createValkeyConnection> | undefined;

  constructor(
    private readonly config: WorkerConfig,
    private readonly logger: Logger,
    private readonly metrics?: FlowForgeMetrics,
  ) {
    this.workerId = config.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.prisma = createPrismaClient(config.databaseUrl);
  }

  async start(): Promise<void> {
    const dbHealth = await checkDatabaseHealth(this.prisma, 3000);
    if (dbHealth.status !== 'up') {
      throw new Error('Worker cannot start: PostgreSQL is unreachable');
    }

    this.smokeConnection = createValkeyConnection(this.config.valkeyUrl);
    this.workflowConnection = createValkeyConnection(this.config.valkeyUrl);
    this.quotaConnection = createValkeyConnection(this.config.valkeyUrl);

    const pong = await this.smokeConnection.ping();
    if (pong !== 'PONG') {
      throw new Error('Worker cannot start: Valkey PING failed');
    }

    // 1. Preserve the Phase 2 infrastructure smoke queue worker separately.
    this.smokeWorker = new Worker<SmokeTestJobPayload, SmokeTestJobResult>(
      INFRA_SMOKE_QUEUE_NAME,
      async (job) => processSmokeJob(job, this.workerId),
      {
        connection: this.smokeConnection,
        concurrency: this.config.concurrency,
      },
    );

    this.smokeWorker.on('completed', (job) => {
      this.logger.info(
        { event: 'worker_job_completed', jobId: job.id, queue: INFRA_SMOKE_QUEUE_NAME },
        'Processed infrastructure smoke job',
      );
    });

    this.smokeWorker.on('failed', (job, error) => {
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

    // 2. Phase 4–6 durable workflow execution & connector queue worker.
    let credentialCipher: CredentialCipher | null = null;
    if (this.config.credentialEncryptionKeys.length > 0) {
      credentialCipher = CredentialCipher.fromEnv(
        this.config.credentialEncryptionKeyVersion,
        this.config.credentialEncryptionKeys,
      );
    }
    const connectorQuota = new ValkeyConnectorQuota(this.quotaConnection, {
      perWorkspacePerMin: this.config.connectorMaxRequestsPerWorkspacePerMin,
      globalPerMin: this.config.connectorMaxRequestsGlobalPerMin,
    });

    const processor = new WorkflowNodeProcessor({
      prisma: this.prisma,
      logger: this.logger,
      workerId: this.workerId,
      connectorRegistry: createDefaultConnectorRegistry(),
      credentialCipher,
      connectorQuota,
      connectorPolicy: {
        fixtureModeEnabled: this.config.connectorFixtureModeEnabled,
        allowLiveWrites: this.config.connectorLiveWritesEnabled,
        httpAllowedHosts: this.config.httpConnectorAllowedHosts,
        httpAllowedPorts: this.config.httpConnectorAllowedPorts,
        requestTimeoutMs: this.config.defaultNodeTimeoutMs,
      },
      agentPolicyConfig: {
        aiHostedProvidersEnabled: this.config.aiHostedProvidersEnabled,
        ollamaEnabled: this.config.ollamaEnabled,
        ollamaBaseUrl: this.config.ollamaBaseUrl,
        mcpServerEnabled: this.config.mcpServerEnabled,
        globalQuotaLimits: {
          maxRequestsPerHour: this.config.aiGlobalMaxRequestsPerHour,
          maxTokensPerHour: this.config.aiGlobalMaxTokensPerHour,
        },
        defaultAgentMaxTokens: this.config.aiDefaultAgentMaxTokens,
        defaultCallTimeoutMs: this.config.aiDefaultCallTimeoutMs,
        defaultTotalTimeoutMs: this.config.aiDefaultTotalTimeoutMs,
      },
      leaseDurationMs: this.config.leaseDurationMs,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      maxConcurrencyPerWorkspace: this.config.maxConcurrencyPerWorkspace,
      defaultNodeTimeoutMs: this.config.defaultNodeTimeoutMs,
      maxAttempts: this.config.maxAttempts,
      metrics: this.metrics,
    });

    this.workflowWorker = new Worker<WorkflowNodeJobPayload, ProcessJobOutcome>(
      WORKFLOW_EXECUTION_QUEUE_NAME,
      async (job) => processor.processJob(job.data),
      {
        connection: this.workflowConnection,
        concurrency: this.config.concurrency,
      },
    );

    this.workflowWorker.on('completed', (job, result) => {
      this.logger.info(
        {
          event: 'workflow_node_job_completed',
          workerId: this.workerId,
          jobId: job.id,
          queue: WORKFLOW_EXECUTION_QUEUE_NAME,
          outcome: result.status,
        },
        'Processed workflow node execution job',
      );
    });

    this.workflowWorker.on('failed', (job, error) => {
      this.logger.warn(
        {
          event: 'workflow_node_job_failed',
          workerId: this.workerId,
          jobId: job?.id,
          queue: WORKFLOW_EXECUTION_QUEUE_NAME,
          errorMessage: sanitizeErrorMessage(error),
        },
        'Workflow node execution job failed',
      );
    });

    await Promise.all([this.smokeWorker.waitUntilReady(), this.workflowWorker.waitUntilReady()]);

    this.logger.info(
      {
        event: 'worker_started',
        workerId: this.workerId,
        queues: [INFRA_SMOKE_QUEUE_NAME, WORKFLOW_EXECUTION_QUEUE_NAME],
        concurrency: this.config.concurrency,
        maxConcurrencyPerWorkspace: this.config.maxConcurrencyPerWorkspace,
        leaseDurationMs: this.config.leaseDurationMs,
      },
      'FlowForge AI worker runtime is ready',
    );
  }

  async stop(): Promise<void> {
    if (this.workflowWorker) {
      await this.workflowWorker.close();
      this.workflowWorker = undefined;
    }

    if (this.smokeWorker) {
      await this.smokeWorker.close();
      this.smokeWorker = undefined;
    }

    if (this.workflowConnection) {
      this.workflowConnection.disconnect();
      this.workflowConnection = undefined;
    }

    if (this.quotaConnection) {
      this.quotaConnection.disconnect();
      this.quotaConnection = undefined;
    }

    if (this.smokeConnection) {
      this.smokeConnection.disconnect();
      this.smokeConnection = undefined;
    }

    await this.prisma.$disconnect();

    this.logger.info(
      { event: 'worker_stopped', workerId: this.workerId },
      'FlowForge AI worker stopped cleanly',
    );
  }
}
