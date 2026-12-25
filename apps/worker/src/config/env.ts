import { z } from 'zod';
import { parseEnv } from '@flowforge/contracts';
import type { LogLevel } from '@flowforge/telemetry';

const LogLevelSchema = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

function isValidUrlWithProtocols(value: string, protocols: readonly string[]): boolean {
  try {
    const parsed = new URL(value);
    return protocols.includes(parsed.protocol);
  } catch {
    return false;
  }
}

export const WorkerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: LogLevelSchema.default('info'),
  DATABASE_URL: z
    .string()
    .min(1)
    .refine(
      (value) => isValidUrlWithProtocols(value, ['postgresql:', 'postgres:']),
      'Must be a valid PostgreSQL connection URL',
    ),
  VALKEY_URL: z
    .string()
    .min(1)
    .refine(
      (value) => isValidUrlWithProtocols(value, ['redis:', 'rediss:']),
      'Must be a valid Valkey/Redis connection URL',
    ),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  SMOKE_TEST_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(10000),
});

export interface WorkerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly logLevel: LogLevel;
  readonly databaseUrl: string;
  readonly valkeyUrl: string;
  readonly concurrency: number;
  readonly smokeTestTimeoutMs: number;
}

export function loadWorkerEnv(
  rawEnv: Record<string, string | undefined> = process.env,
): WorkerConfig {
  const parsed = parseEnv(WorkerEnvSchema, rawEnv, '@flowforge/worker');
  return {
    nodeEnv: parsed.NODE_ENV,
    logLevel: parsed.LOG_LEVEL,
    databaseUrl: parsed.DATABASE_URL,
    valkeyUrl: parsed.VALKEY_URL,
    concurrency: parsed.WORKER_CONCURRENCY,
    smokeTestTimeoutMs: parsed.SMOKE_TEST_TIMEOUT_MS,
  };
}
