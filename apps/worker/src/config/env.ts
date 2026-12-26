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
  WORKER_ID: z.string().trim().min(1).max(128).optional(),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  WORKER_MAX_CONCURRENCY_PER_WORKSPACE: z.coerce.number().int().min(1).max(16).default(2),
  WORKER_LEASE_DURATION_MS: z.coerce.number().int().min(500).max(300000).default(15000),
  WORKER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(100).max(60000).default(5000),
  WORKER_DEFAULT_NODE_TIMEOUT_MS: z.coerce.number().int().min(100).max(300000).default(15000),
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  SMOKE_TEST_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(10000),
});

export interface WorkerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly logLevel: LogLevel;
  readonly databaseUrl: string;
  readonly valkeyUrl: string;
  readonly workerId?: string;
  readonly concurrency: number;
  readonly maxConcurrencyPerWorkspace: number;
  readonly leaseDurationMs: number;
  readonly heartbeatIntervalMs: number;
  readonly defaultNodeTimeoutMs: number;
  readonly maxAttempts: number;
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
    workerId: parsed.WORKER_ID,
    concurrency: parsed.WORKER_CONCURRENCY,
    maxConcurrencyPerWorkspace: parsed.WORKER_MAX_CONCURRENCY_PER_WORKSPACE,
    leaseDurationMs: parsed.WORKER_LEASE_DURATION_MS,
    heartbeatIntervalMs: parsed.WORKER_HEARTBEAT_INTERVAL_MS,
    defaultNodeTimeoutMs: parsed.WORKER_DEFAULT_NODE_TIMEOUT_MS,
    maxAttempts: parsed.WORKER_MAX_ATTEMPTS,
    smokeTestTimeoutMs: parsed.SMOKE_TEST_TIMEOUT_MS,
  };
}
