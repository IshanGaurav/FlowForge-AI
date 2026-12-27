import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import {
  FlowForgeMetrics,
  createLogger,
  initTelemetry,
  sanitizeErrorMessage,
  startLoopbackMetricsServer,
} from '@flowforge/telemetry';
import { loadWorkerEnv } from './config/env';
import { WorkerRuntime } from './worker-runtime';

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

async function bootstrap(): Promise<void> {
  loadRootEnv();
  const config = loadWorkerEnv(process.env);
  const telemetry = initTelemetry({
    serviceName: '@flowforge/worker',
    serviceVersion: '0.9.0',
    enabled: config.otelEnabled,
    otlpEndpoint: config.otelExporterEndpoint,
    sampleRatio: config.otelSampleRatio,
  });
  const metrics = new FlowForgeMetrics({ service: '@flowforge/worker', collectDefaults: true });
  metrics.workerConcurrencyCapacity.set(config.concurrency);
  const logger = createLogger({
    service: '@flowforge/worker',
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

  const runtime = new WorkerRuntime(config, logger, metrics);
  await runtime.start();

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    logger.info({ event: 'worker_shutdown_initiated', signal }, 'Shutting down worker');
    try {
      await runtime.stop();
      if (metricsServer) await metricsServer.close();
      await telemetry.shutdown();
      process.exit(0);
    } catch (error) {
      logger.error(
        { event: 'worker_shutdown_error', errorMessage: sanitizeErrorMessage(error) },
        'Error during worker shutdown',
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

bootstrap().catch((error: unknown) => {
  const message =
    error instanceof Error && error.name === 'EnvValidationError'
      ? error.message
      : sanitizeErrorMessage(error, 'Failed to start FlowForge AI worker');
  console.error(message);
  process.exit(1);
});
