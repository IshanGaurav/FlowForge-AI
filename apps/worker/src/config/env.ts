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
  AI_HOSTED_PROVIDERS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  OLLAMA_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  OLLAMA_BASE_URL: z
    .string()
    .trim()
    .default('http://127.0.0.1:11434')
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return (
          parsed.protocol === 'http:' &&
          (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
        );
      } catch {
        return false;
      }
    }, 'OLLAMA_BASE_URL must be an http:// loopback URL (127.0.0.1 or localhost)'),
  AI_GLOBAL_MAX_REQUESTS_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(200),
  AI_GLOBAL_MAX_TOKENS_PER_HOUR: z.coerce.number().int().min(1000).max(100000000).default(200000),
  AI_DEFAULT_WORKSPACE_MAX_REQUESTS_PER_HOUR: z.coerce.number().int().min(1).max(10000).default(60),
  AI_DEFAULT_WORKSPACE_MAX_TOKENS_PER_HOUR: z.coerce
    .number()
    .int()
    .min(500)
    .max(10000000)
    .default(60000),
  AI_DEFAULT_AGENT_MAX_TOKENS: z.coerce.number().int().min(200).max(64000).default(8000),
  AI_DEFAULT_CALL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(20000),
  AI_DEFAULT_TOTAL_TIMEOUT_MS: z.coerce.number().int().min(2000).max(300000).default(90000),
  MCP_SERVER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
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
  WORKER_METRICS_PORT: z.coerce.number().int().min(0).max(65535).default(0),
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
  readonly aiHostedProvidersEnabled: boolean;
  readonly ollamaEnabled: boolean;
  readonly ollamaBaseUrl: string;
  readonly aiGlobalMaxRequestsPerHour: number;
  readonly aiGlobalMaxTokensPerHour: number;
  readonly aiDefaultWorkspaceMaxRequestsPerHour: number;
  readonly aiDefaultWorkspaceMaxTokensPerHour: number;
  readonly aiDefaultAgentMaxTokens: number;
  readonly aiDefaultCallTimeoutMs: number;
  readonly aiDefaultTotalTimeoutMs: number;
  readonly mcpServerEnabled: boolean;
  readonly otelEnabled: boolean;
  readonly otelExporterEndpoint: string;
  readonly otelSampleRatio: number;
  readonly metricsScrapeToken: string;
  readonly metricsAdditionalTrustedHosts: readonly string[];
  readonly metricsAllowSelfIpHost: boolean;
  readonly metricsBindHost: '127.0.0.1' | '0.0.0.0';
  readonly metricsPort: number;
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
    aiHostedProvidersEnabled: parsed.AI_HOSTED_PROVIDERS_ENABLED,
    ollamaEnabled: parsed.OLLAMA_ENABLED,
    ollamaBaseUrl: parsed.OLLAMA_BASE_URL,
    aiGlobalMaxRequestsPerHour: parsed.AI_GLOBAL_MAX_REQUESTS_PER_HOUR,
    aiGlobalMaxTokensPerHour: parsed.AI_GLOBAL_MAX_TOKENS_PER_HOUR,
    aiDefaultWorkspaceMaxRequestsPerHour: parsed.AI_DEFAULT_WORKSPACE_MAX_REQUESTS_PER_HOUR,
    aiDefaultWorkspaceMaxTokensPerHour: parsed.AI_DEFAULT_WORKSPACE_MAX_TOKENS_PER_HOUR,
    aiDefaultAgentMaxTokens: parsed.AI_DEFAULT_AGENT_MAX_TOKENS,
    aiDefaultCallTimeoutMs: parsed.AI_DEFAULT_CALL_TIMEOUT_MS,
    aiDefaultTotalTimeoutMs: parsed.AI_DEFAULT_TOTAL_TIMEOUT_MS,
    mcpServerEnabled: parsed.MCP_SERVER_ENABLED,
    otelEnabled: parsed.OTEL_ENABLED,
    otelExporterEndpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelSampleRatio: parsed.OTEL_TRACES_SAMPLER_RATIO,
    metricsScrapeToken: parsed.METRICS_SCRAPE_TOKEN,
    metricsAdditionalTrustedHosts: parsed.METRICS_ADDITIONAL_TRUSTED_HOSTS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    metricsAllowSelfIpHost: parsed.METRICS_ALLOW_SELF_IP_HOST,
    metricsBindHost: parsed.METRICS_BIND_HOST,
    metricsPort: parsed.WORKER_METRICS_PORT,
  };
}
