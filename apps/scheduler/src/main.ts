import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Queue } from 'bullmq';
import dotenv from 'dotenv';
import Redis from 'ioredis';
import {
  WORKFLOW_EXECUTION_QUEUE_NAME,
  type DependencyHealth,
  type WorkflowNodeJobPayload,
} from '@flowforge/contracts';
import { CredentialCipher, createDefaultConnectorRegistry } from '@flowforge/connectors';
import { checkDatabaseHealth, createPrismaClient } from '@flowforge/database';
import { createLogger, sanitizeErrorMessage } from '@flowforge/telemetry';
import { loadSchedulerEnv } from './config/env';
import { SchedulerRuntime } from './scheduler-runtime';
import { OutboxDispatcher } from './services/outbox-dispatcher.service';
import { RecoveryReconciler } from './services/recovery-reconciler.service';
import { ScheduleTriggerService } from './services/schedule-trigger.service';

function loadRootEnv(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '..', '..', '.env'),
    resolve(__dirname, '..', '..', '..', '.env'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      dotenv.config({ path: candidate, override: false, quiet: true });
      break;
    }
  }
}

export function createLiveSchedulerRuntime(
  config: ReturnType<typeof loadSchedulerEnv>,
  logger: ReturnType<typeof createLogger>,
): SchedulerRuntime {
  const prisma = createPrismaClient(config.databaseUrl);
  const valkey = new Redis(config.valkeyUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 2000,
    commandTimeout: 2000,
    retryStrategy: () => null,
  });
  valkey.on('error', () => {
    // Reported through sanitized health probe.
  });

  const queueConnection = new Redis(config.valkeyUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
  queueConnection.on('error', () => {
    // Logged safely by dispatcher/reconciler operations.
  });

  const queue = new Queue<WorkflowNodeJobPayload>(WORKFLOW_EXECUTION_QUEUE_NAME, {
    connection: queueConnection,
  });

  const dispatcher = new OutboxDispatcher({
    prisma,
    queue,
    logger,
    batchSize: config.outboxBatchSize,
    claimTtlMs: config.claimTtlMs,
    queueName: WORKFLOW_EXECUTION_QUEUE_NAME,
  });

  let credentialCipher: CredentialCipher | null = null;
  if (config.credentialEncryptionKeys.length > 0) {
    credentialCipher = CredentialCipher.fromEnv(
      config.credentialEncryptionKeyVersion,
      config.credentialEncryptionKeys,
    );
  }

  const reconciler = new RecoveryReconciler({
    prisma,
    queue,
    logger,
    connectorRegistry: createDefaultConnectorRegistry(),
    credentialCipher,
    connectorPolicy: {
      fixtureModeEnabled: config.connectorFixtureModeEnabled,
      allowLiveWrites: config.connectorLiveWritesEnabled,
      httpAllowedHosts: [],
      httpAllowedPorts: [443],
      requestTimeoutMs: 5000,
    },
    reconcileGraceMs: config.reconcileGraceMs,
    defaultMaxAttempts: config.workerMaxAttempts,
  });

  const scheduleTriggers = new ScheduleTriggerService({ prisma, logger });

  const checkValkey = async (): Promise<DependencyHealth> => {
    const startedAt = Date.now();
    try {
      if (valkey.status === 'wait' || valkey.status === 'end') {
        await valkey.connect();
      }
      const pong = await valkey.ping();
      if (pong !== 'PONG') {
        throw new Error('Unexpected Valkey PING reply');
      }
      return { status: 'up', latencyMs: Date.now() - startedAt };
    } catch {
      return {
        status: 'down',
        latencyMs: Date.now() - startedAt,
        message: 'Valkey is unreachable or timed out',
      };
    }
  };

  return new SchedulerRuntime({
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    outboxPollIntervalMs: config.outboxPollIntervalMs,
    recoveryIntervalMs: config.recoveryIntervalMs,
    reconcileIntervalMs: config.reconcileIntervalMs,
    schedulePollIntervalMs: config.triggerPollIntervalMs,
    logger,
    checkDatabase: () => checkDatabaseHealth(prisma, 2000),
    checkValkey,
    dispatchOutboxTick: async () => {
      await dispatcher.dispatchBatch(config.outboxBatchSize);
    },
    recoveryTick: async () => {
      await reconciler.reapExpiredOutboxClaims(config.outboxBatchSize);
      await reconciler.reapExpiredWorkerLeases(config.outboxBatchSize);
      await reconciler.promoteDueRetries(config.outboxBatchSize);
      await reconciler.reapExpiredApprovals(config.outboxBatchSize);
      await reconciler.reconcileAbandonedUsageReservations(config.aiReservationStaleMs);
    },
    reconcileTick: async () => {
      await reconciler.reconcileStaleReadyNodes(config.outboxBatchSize);
    },
    scheduleTick: async () => {
      await scheduleTriggers.processDueSchedules(config.outboxBatchSize);
    },
    closeConnections: async () => {
      await queue.close();
      queueConnection.disconnect();
      valkey.disconnect();
      await prisma.$disconnect();
    },
  });
}

async function bootstrap(): Promise<void> {
  loadRootEnv();
  const config = loadSchedulerEnv(process.env);
  const logger = createLogger({
    service: '@flowforge/scheduler',
    level: config.logLevel,
    pretty: config.nodeEnv === 'development',
  });

  const runtime = createLiveSchedulerRuntime(config, logger);
  await runtime.start();

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    logger.info({ event: 'scheduler_shutdown_initiated', signal }, 'Shutting down scheduler');
    try {
      await runtime.stop();
      process.exit(0);
    } catch (error) {
      logger.error(
        { event: 'scheduler_shutdown_error', errorMessage: sanitizeErrorMessage(error) },
        'Error during scheduler shutdown',
      );
      process.exit(1);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

if (require.main === module) {
  bootstrap().catch((error: unknown) => {
    const message =
      error instanceof Error && error.name === 'EnvValidationError'
        ? error.message
        : sanitizeErrorMessage(error, 'Failed to start FlowForge AI scheduler');
    console.error(message);
    process.exit(1);
  });
}
