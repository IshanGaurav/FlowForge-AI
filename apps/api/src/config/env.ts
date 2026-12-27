import { z } from 'zod';
import { parseEnv } from '@flowforge/contracts';
import type { LogLevel } from '@flowforge/telemetry';

const LogLevelSchema = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

const BooleanStringSchema = z.enum(['true', 'false']).transform((value) => value === 'true');

function isValidUrlWithProtocols(value: string, protocols: readonly string[]): boolean {
  try {
    const parsed = new URL(value);
    return protocols.includes(parsed.protocol);
  } catch {
    return false;
  }
}

export const ApiEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: LogLevelSchema.default('info'),
    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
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
    CORS_ALLOWED_ORIGINS: z
      .string()
      .min(1)
      .transform((raw) =>
        raw
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0),
      )
      .refine((origins) => origins.length > 0, 'Must specify at least one allowed CORS origin')
      .refine(
        (origins) =>
          origins.every((origin) => isValidUrlWithProtocols(origin, ['http:', 'https:'])),
        'Each CORS origin must be a valid http:// or https:// origin',
      ),
    HEALTH_CHECK_TIMEOUT_MS: z.coerce.number().int().min(100).max(15000).default(2000),
    CSRF_SECRET: z.string().min(32, 'Must be at least 32 characters long'),
    SESSION_COOKIE_NAME: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid cookie name')
      .default('ff_session'),
    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
    SESSION_COOKIE_SECURE: BooleanStringSchema.default(true),
    AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
    AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: z.coerce.number().int().min(1).max(1000).default(20),
    AUTH_LOGIN_MAX_ATTEMPTS_PER_ACCOUNT: z.coerce.number().int().min(1).max(1000).default(10),
    AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: z.coerce.number().int().min(1).max(1000).default(10),
    ARGON2_MEMORY_KIB: z.coerce.number().int().min(19456).max(131072).default(19456),
    ARGON2_TIME_COST: z.coerce.number().int().min(2).max(10).default(2),
    ARGON2_PARALLELISM: z.coerce.number().int().min(1).max(4).default(1),
    ARGON2_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
    SSE_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(10000).default(500),
    SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
    SSE_REAUTH_INTERVAL_MS: z.coerce.number().int().min(100).max(60000).default(10000),
    SSE_MAX_LIFETIME_MS: z.coerce.number().int().min(1000).max(3600000).default(300000),
    SSE_MAX_CONCURRENT_PER_USER: z.coerce.number().int().min(1).max(50).default(5),
    SSE_MAX_CONCURRENT_GLOBAL: z.coerce.number().int().min(1).max(1000).default(100),
    SSE_BATCH_SIZE: z.coerce.number().int().min(1).max(200).default(50),
    CREDENTIAL_ENCRYPTION_KEY_VERSION: z.string().trim().min(1).max(32).default('v1'),
    CREDENTIAL_ENCRYPTION_KEYS: z.string().trim().default(''),
    CONNECTOR_FIXTURE_MODE_ENABLED: BooleanStringSchema.default(true),
    CONNECTOR_LIVE_WRITES_ENABLED: BooleanStringSchema.default(false),
    HTTP_CONNECTOR_ALLOWED_HOSTS: z.string().trim().default(''),
    HTTP_CONNECTOR_ALLOWED_PORTS: z.string().trim().default('443'),
    CONNECTOR_MAX_REQUESTS_PER_WORKSPACE_PER_MIN: z.coerce
      .number()
      .int()
      .min(1)
      .max(10000)
      .default(60),
    CONNECTOR_MAX_REQUESTS_GLOBAL_PER_MIN: z.coerce.number().int().min(1).max(100000).default(300),
    WEBHOOK_RATE_LIMIT_MAX_PER_MIN: z.coerce.number().int().min(1).max(10000).default(60),
    AI_HOSTED_PROVIDERS_ENABLED: BooleanStringSchema.default(false),
    OLLAMA_ENABLED: BooleanStringSchema.default(false),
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
    AI_DEFAULT_WORKSPACE_MAX_REQUESTS_PER_HOUR: z.coerce
      .number()
      .int()
      .min(1)
      .max(10000)
      .default(60),
    AI_DEFAULT_WORKSPACE_MAX_TOKENS_PER_HOUR: z.coerce
      .number()
      .int()
      .min(500)
      .max(10000000)
      .default(60000),
    AI_DEFAULT_AGENT_MAX_TOKENS: z.coerce.number().int().min(200).max(64000).default(8000),
    AI_DEFAULT_CALL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(20000),
    AI_DEFAULT_TOTAL_TIMEOUT_MS: z.coerce.number().int().min(2000).max(300000).default(90000),
    MCP_SERVER_ENABLED: BooleanStringSchema.default(true),
    OTEL_ENABLED: BooleanStringSchema.default(false),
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
    METRICS_ALLOW_SELF_IP_HOST: BooleanStringSchema.default(false),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production' && !data.SESSION_COOKIE_SECURE) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_COOKIE_SECURE'],
        message: 'SESSION_COOKIE_SECURE must be true in production',
      });
    }
    if (data.NODE_ENV === 'production' && data.CREDENTIAL_ENCRYPTION_KEYS.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['CREDENTIAL_ENCRYPTION_KEYS'],
        message: 'CREDENTIAL_ENCRYPTION_KEYS is required in production',
      });
    }
  });

export interface ApiConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly logLevel: LogLevel;
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  readonly valkeyUrl: string;
  readonly corsAllowedOrigins: readonly string[];
  readonly healthCheckTimeoutMs: number;
  readonly csrfSecret: string;
  readonly sessionCookieName: string;
  readonly sessionTtlHours: number;
  readonly sessionCookieSecure: boolean;
  readonly authRateLimitWindowSeconds: number;
  readonly authLoginMaxAttemptsPerIp: number;
  readonly authLoginMaxAttemptsPerAccount: number;
  readonly authRegisterMaxAttemptsPerIp: number;
  readonly argon2MemoryKib: number;
  readonly argon2TimeCost: number;
  readonly argon2Parallelism: number;
  readonly argon2MaxConcurrency: number;
  readonly ssePollIntervalMs: number;
  readonly sseHeartbeatIntervalMs: number;
  readonly sseReauthIntervalMs: number;
  readonly sseMaxLifetimeMs: number;
  readonly sseMaxConcurrentPerUser: number;
  readonly sseMaxConcurrentGlobal: number;
  readonly sseBatchSize: number;
  readonly credentialEncryptionKeyVersion: string;
  readonly credentialEncryptionKeys: string;
  readonly connectorFixtureModeEnabled: boolean;
  readonly connectorLiveWritesEnabled: boolean;
  readonly httpConnectorAllowedHosts: readonly string[];
  readonly httpConnectorAllowedPorts: readonly number[];
  readonly connectorMaxRequestsPerWorkspacePerMin: number;
  readonly connectorMaxRequestsGlobalPerMin: number;
  readonly webhookRateLimitMaxPerMin: number;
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
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parsePortList(raw: string): number[] {
  return parseCsvList(raw)
    .map((item) => Number(item))
    .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535);
}

export function loadApiEnv(rawEnv: Record<string, string | undefined> = process.env): ApiConfig {
  const parsed = parseEnv(ApiEnvSchema, rawEnv, '@flowforge/api');
  return {
    nodeEnv: parsed.NODE_ENV,
    logLevel: parsed.LOG_LEVEL,
    host: parsed.API_HOST,
    port: parsed.API_PORT,
    databaseUrl: parsed.DATABASE_URL,
    valkeyUrl: parsed.VALKEY_URL,
    corsAllowedOrigins: parsed.CORS_ALLOWED_ORIGINS,
    healthCheckTimeoutMs: parsed.HEALTH_CHECK_TIMEOUT_MS,
    csrfSecret: parsed.CSRF_SECRET,
    sessionCookieName: parsed.SESSION_COOKIE_NAME,
    sessionTtlHours: parsed.SESSION_TTL_HOURS,
    sessionCookieSecure: parsed.SESSION_COOKIE_SECURE,
    authRateLimitWindowSeconds: parsed.AUTH_RATE_LIMIT_WINDOW_SECONDS,
    authLoginMaxAttemptsPerIp: parsed.AUTH_LOGIN_MAX_ATTEMPTS_PER_IP,
    authLoginMaxAttemptsPerAccount: parsed.AUTH_LOGIN_MAX_ATTEMPTS_PER_ACCOUNT,
    authRegisterMaxAttemptsPerIp: parsed.AUTH_REGISTER_MAX_ATTEMPTS_PER_IP,
    argon2MemoryKib: parsed.ARGON2_MEMORY_KIB,
    argon2TimeCost: parsed.ARGON2_TIME_COST,
    argon2Parallelism: parsed.ARGON2_PARALLELISM,
    argon2MaxConcurrency: parsed.ARGON2_MAX_CONCURRENCY,
    ssePollIntervalMs: parsed.SSE_POLL_INTERVAL_MS,
    sseHeartbeatIntervalMs: parsed.SSE_HEARTBEAT_INTERVAL_MS,
    sseReauthIntervalMs: parsed.SSE_REAUTH_INTERVAL_MS,
    sseMaxLifetimeMs: parsed.SSE_MAX_LIFETIME_MS,
    sseMaxConcurrentPerUser: parsed.SSE_MAX_CONCURRENT_PER_USER,
    sseMaxConcurrentGlobal: parsed.SSE_MAX_CONCURRENT_GLOBAL,
    sseBatchSize: parsed.SSE_BATCH_SIZE,
    credentialEncryptionKeyVersion: parsed.CREDENTIAL_ENCRYPTION_KEY_VERSION,
    credentialEncryptionKeys: parsed.CREDENTIAL_ENCRYPTION_KEYS,
    connectorFixtureModeEnabled: parsed.CONNECTOR_FIXTURE_MODE_ENABLED,
    connectorLiveWritesEnabled: parsed.CONNECTOR_LIVE_WRITES_ENABLED,
    httpConnectorAllowedHosts: parseCsvList(parsed.HTTP_CONNECTOR_ALLOWED_HOSTS),
    httpConnectorAllowedPorts: parsePortList(parsed.HTTP_CONNECTOR_ALLOWED_PORTS),
    connectorMaxRequestsPerWorkspacePerMin: parsed.CONNECTOR_MAX_REQUESTS_PER_WORKSPACE_PER_MIN,
    connectorMaxRequestsGlobalPerMin: parsed.CONNECTOR_MAX_REQUESTS_GLOBAL_PER_MIN,
    webhookRateLimitMaxPerMin: parsed.WEBHOOK_RATE_LIMIT_MAX_PER_MIN,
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
    metricsAdditionalTrustedHosts: parseCsvList(parsed.METRICS_ADDITIONAL_TRUSTED_HOSTS),
    metricsAllowSelfIpHost: parsed.METRICS_ALLOW_SELF_IP_HOST,
  };
}
