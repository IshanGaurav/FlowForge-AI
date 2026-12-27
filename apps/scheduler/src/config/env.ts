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
  SCHEDULER_OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60000).default(250),
  SCHEDULER_RECOVERY_INTERVAL_MS: z.coerce.number().int().min(200).max(60000).default(2000),
  SCHEDULER_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(500).max(120000).default(5000),
  SCHEDULER_TRIGGER_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60000).default(1000),
  SCHEDULER_OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(200).default(25),
  SCHEDULER_CLAIM_TTL_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
  SCHEDULER_RECONCILE_GRACE_MS: z.coerce.number().int().min(1000).max(300000).default(15000),
  SCHEDULER_HEALTH_CHECK_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).default(5000),
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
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
  AI_RESERVATION_STALE_MS: z.coerce.number().int().min(1000).max(3600000).default(120000),
  OTEL_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z
    .string()
    .trim()
    .default('http://127.0.0.1:4318/v1/traces')
    .refine(
      (v) => isValidUrlWithProtocols(v, ['http:', 'https:']),
      'OTEL_EXPORTER_OTLP_ENDPOINT must be a valid http:// or https:// URL',
    ),
  OTEL_TRACES_SAMPLER_RATIO: z.coerce.number().min(0).max(1).default(1),
  METRICS_SCRAPE_TOKEN: z.string().trim().default(''),
  METRICS_ADDITIONAL_TRUSTED_HOSTS: z.string().trim().default(''),
  METRICS_ALLOW_SELF_IP_HOST: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  METRICS_BIND_HOST: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'),
  SCHEDULER_METRICS_PORT: z.coerce.number().int().min(0).max(65535).default(0),
});

export interface SchedulerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly logLevel: LogLevel;
  readonly databaseUrl: string;
  readonly valkeyUrl: string;
  readonly heartbeatIntervalMs: number;
  readonly outboxPollIntervalMs: number;
  readonly recoveryIntervalMs: number;
  readonly reconcileIntervalMs: number;
  readonly triggerPollIntervalMs: number;
  readonly outboxBatchSize: number;
  readonly claimTtlMs: number;
  readonly reconcileGraceMs: number;
  readonly healthCheckTimeoutMs: number;
  readonly workerMaxAttempts: number;
  readonly credentialEncryptionKeyVersion: string;
  readonly credentialEncryptionKeys: string;
  readonly connectorFixtureModeEnabled: boolean;
  readonly connectorLiveWritesEnabled: boolean;
  readonly aiReservationStaleMs: number;
  readonly otelEnabled: boolean;
  readonly otelExporterEndpoint: string;
  readonly otelSampleRatio: number;
  readonly metricsScrapeToken: string;
  readonly metricsAdditionalTrustedHosts: readonly string[];
  readonly metricsAllowSelfIpHost: boolean;
  readonly metricsBindHost: '127.0.0.1' | '0.0.0.0';
  readonly metricsPort: number;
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
    outboxPollIntervalMs: parsed.SCHEDULER_OUTBOX_POLL_INTERVAL_MS,
    recoveryIntervalMs: parsed.SCHEDULER_RECOVERY_INTERVAL_MS,
    reconcileIntervalMs: parsed.SCHEDULER_RECONCILE_INTERVAL_MS,
    triggerPollIntervalMs: parsed.SCHEDULER_TRIGGER_POLL_INTERVAL_MS,
    outboxBatchSize: parsed.SCHEDULER_OUTBOX_BATCH_SIZE,
    claimTtlMs: parsed.SCHEDULER_CLAIM_TTL_MS,
    reconcileGraceMs: parsed.SCHEDULER_RECONCILE_GRACE_MS,
    healthCheckTimeoutMs: parsed.SCHEDULER_HEALTH_CHECK_TIMEOUT_MS,
    workerMaxAttempts: parsed.WORKER_MAX_ATTEMPTS,
    credentialEncryptionKeyVersion: parsed.CREDENTIAL_ENCRYPTION_KEY_VERSION,
    credentialEncryptionKeys: parsed.CREDENTIAL_ENCRYPTION_KEYS,
    connectorFixtureModeEnabled: parsed.CONNECTOR_FIXTURE_MODE_ENABLED,
    connectorLiveWritesEnabled: parsed.CONNECTOR_LIVE_WRITES_ENABLED,
    aiReservationStaleMs: parsed.AI_RESERVATION_STALE_MS,
    otelEnabled: parsed.OTEL_ENABLED,
    otelExporterEndpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelSampleRatio: parsed.OTEL_TRACES_SAMPLER_RATIO,
    metricsScrapeToken: parsed.METRICS_SCRAPE_TOKEN,
    metricsAdditionalTrustedHosts: parsed.METRICS_ADDITIONAL_TRUSTED_HOSTS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    metricsAllowSelfIpHost: parsed.METRICS_ALLOW_SELF_IP_HOST,
    metricsBindHost: parsed.METRICS_BIND_HOST,
    metricsPort: parsed.SCHEDULER_METRICS_PORT,
  };
}
