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
  CREDENTIAL_ENCRYPTION_KEY_VERSION: z.string().trim().min(1).max(32).default('v1'),
  CREDENTIAL_ENCRYPTION_KEYS: z.string().trim().default(''),
  CONNECTOR_FIXTURE_MODE_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  CONNECTOR_LIVE_WRITES_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  HTTP_CONNECTOR_ALLOWED_HOSTS: z.string().trim().default(''),
  HTTP_CONNECTOR_ALLOWED_PORTS: z.string().trim().default('443'),
  CONNECTOR_MAX_REQUESTS_PER_WORKSPACE_PER_MIN: z.coerce
    .number()
    .int()
    .min(1)
    .max(10000)
    .default(60),
  CONNECTOR_MAX_REQUESTS_GLOBAL_PER_MIN: z.coerce.number().int().min(1).max(100000).default(300),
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
  readonly credentialEncryptionKeyVersion: string;
  readonly credentialEncryptionKeys: string;
  readonly connectorFixtureModeEnabled: boolean;
  readonly connectorLiveWritesEnabled: boolean;
  readonly httpConnectorAllowedHosts: readonly string[];
  readonly httpConnectorAllowedPorts: readonly number[];
  readonly connectorMaxRequestsPerWorkspacePerMin: number;
  readonly connectorMaxRequestsGlobalPerMin: number;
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
    credentialEncryptionKeyVersion: parsed.CREDENTIAL_ENCRYPTION_KEY_VERSION,
    credentialEncryptionKeys: parsed.CREDENTIAL_ENCRYPTION_KEYS,
    connectorFixtureModeEnabled: parsed.CONNECTOR_FIXTURE_MODE_ENABLED,
    connectorLiveWritesEnabled: parsed.CONNECTOR_LIVE_WRITES_ENABLED,
    httpConnectorAllowedHosts: parsed.HTTP_CONNECTOR_ALLOWED_HOSTS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    httpConnectorAllowedPorts: parsed.HTTP_CONNECTOR_ALLOWED_PORTS.split(',')
      .map((s) => Number(s.trim()))
      .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535),
    connectorMaxRequestsPerWorkspacePerMin: parsed.CONNECTOR_MAX_REQUESTS_PER_WORKSPACE_PER_MIN,
    connectorMaxRequestsGlobalPerMin: parsed.CONNECTOR_MAX_REQUESTS_GLOBAL_PER_MIN,
  };
}
