import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { createLogger, sanitizeErrorMessage } from '@flowforge/telemetry';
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
  const logger = createLogger({
    service: '@flowforge/worker',
    level: config.logLevel,
    pretty: config.nodeEnv === 'development',
  });

  const runtime = new WorkerRuntime(config, logger);
  await runtime.start();

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    logger.info({ event: 'worker_shutdown_initiated', signal }, 'Shutting down worker');
    try {
      await runtime.stop();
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
