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

export const SchedulerEnvSchema = z.object({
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
  SCHEDULER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
});

export interface SchedulerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly logLevel: LogLevel;
  readonly databaseUrl: string;
  readonly valkeyUrl: string;
  readonly heartbeatIntervalMs: number;
}

export function loadSchedulerEnv(
  rawEnv: Record<string, string | undefined> = process.env,
): SchedulerConfig {
  const parsed = parseEnv(SchedulerEnvSchema, rawEnv, '@flowforge/scheduler');
  return {
    nodeEnv: parsed.NODE_ENV,
    logLevel: parsed.LOG_LEVEL,
    databaseUrl: parsed.DATABASE_URL,
    valkeyUrl: parsed.VALKEY_URL,
    heartbeatIntervalMs: parsed.SCHEDULER_HEARTBEAT_INTERVAL_MS,
  };
}
