import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { createLogger, sanitizeErrorMessage } from '@flowforge/telemetry';
import { loadWorkerEnv } from './config/env';
import { runQueueSmokeTest } from './smoke-test';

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

async function main(): Promise<void> {
  loadRootEnv();
  const config = loadWorkerEnv(process.env);
  const logger = createLogger({
    service: '@flowforge/worker-smoke',
    level: config.logLevel,
    pretty: config.nodeEnv === 'development',
  });

  const outcome = await runQueueSmokeTest({
    valkeyUrl: config.valkeyUrl,
    timeoutMs: config.smokeTestTimeoutMs,
    logger,
  });

  console.info(
    JSON.stringify({
      event: 'queue_smoke_test_passed',
      queueName: outcome.queueName,
      jobId: outcome.jobId,
      testId: outcome.testId,
      checksumVerified: outcome.actualChecksum === outcome.expectedChecksum,
      durationMs: outcome.durationMs,
      workerId: outcome.result.workerId,
      processedMessage: outcome.result.processedMessage,
    }),
  );
}

main().catch((error: unknown) => {
  const message =
    error instanceof Error && error.name === 'EnvValidationError'
      ? error.message
      : sanitizeErrorMessage(error, 'BullMQ/Valkey smoke test failed');
  console.error(message);
  process.exit(1);
});
