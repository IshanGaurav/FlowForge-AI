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
import {
  FlowForgeMetrics,
  createLogger,
  initTelemetry,
  sanitizeErrorMessage,
  startLoopbackMetricsServer,
} from '@flowforge/telemetry';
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
  metrics?: FlowForgeMetrics,
): SchedulerRuntime {
  const prisma = createPrismaClient(config.databaseUrl);
  const valkey = new Redis(config.valkeyUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: config.healthCheckTimeoutMs,
    commandTimeout: config.healthCheckTimeoutMs,
    retryStrategy: () => null,
  });
  valkey.on('error', () => {
    // Reported through sanitized health probe.
  });

  const queueConnection = new Redis(config.valkeyUrl, {
    lazyConnect: true,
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
    metrics,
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
    metrics,
  });

  const scheduleTriggers = new ScheduleTriggerService({ prisma, logger, metrics });

  const checkValkey = async (): Promise<DependencyHealth> => {
    const startedAt = Date.now();
    try {
      if (valkey.status !== 'ready') {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error('Valkey connection timed out'));
          }, config.healthCheckTimeoutMs);
          timer.unref?.();
          const cleanup = () => {
            clearTimeout(timer);
            valkey.off('ready', onReady);
            valkey.off('error', onError);
          };
          const onReady = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
          };
          const onError = (err: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err instanceof Error ? err : new Error('Valkey connection failed'));
          };
          valkey.once('ready', onReady);
          valkey.once('error', onError);
          if (valkey.status === 'wait' || valkey.status === 'end' || valkey.status === 'close') {
            void valkey.connect().catch((err: unknown) => {
              if (valkey.status === 'connecting' || valkey.status === 'connect') return;
              onError(err);
            });
          }
        });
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
    checkDatabase: () => checkDatabaseHealth(prisma, config.healthCheckTimeoutMs),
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
  const telemetry = initTelemetry({
    serviceName: '@flowforge/scheduler',
    serviceVersion: '0.9.0',
    enabled: config.otelEnabled,
    otlpEndpoint: config.otelExporterEndpoint,
    sampleRatio: config.otelSampleRatio,
  });
  const metrics = new FlowForgeMetrics({ service: '@flowforge/scheduler', collectDefaults: true });
  const logger = createLogger({
    service: '@flowforge/scheduler',
    level: config.logLevel,
    pretty: config.nodeEnv === 'development',
  });

  const metricsServer =
    config.metricsPort > 0
      ? await startLoopbackMetricsServer({
          port: config.metricsPort,
          host: config.metricsBindHost,
          token: config.metricsScrapeToken,
          nodeEnv: config.nodeEnv,
          additionalTrustedHosts: config.metricsAdditionalTrustedHosts,
          allowSelfIpHost: config.metricsAllowSelfIpHost,
          metrics,
          logger,
        })
      : null;

  const runtime = createLiveSchedulerRuntime(config, logger, metrics);
  await runtime.start();

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    logger.info({ event: 'scheduler_shutdown_initiated', signal }, 'Shutting down scheduler');
    try {
      await runtime.stop();
      if (metricsServer) await metricsServer.close();
      await telemetry.shutdown();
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
