import { trace } from '@opentelemetry/api';
import pino, { type Logger, type LoggerOptions } from 'pino';
import { sanitizeLogValue } from './redact';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface CreateLoggerOptions {
  service: string;
  level?: LogLevel;
  pretty?: boolean;
  /** Optional custom writable destination stream (useful for unit tests capturing logs). */
  destination?: pino.DestinationStream;
}

const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-hub-signature-256"]',
  'req.headers["x-goog-api-key"]',
  'req.headers["x-api-key"]',
  'headers.authorization',
  'headers.cookie',
  'headers["x-hub-signature-256"]',
  'headers["x-goog-api-key"]',
  'headers["x-api-key"]',
  'password',
  'passwordHash',
  'token',
  'tokenHash',
  'secret',
  'apiKey',
  'geminiApiKey',
  'groqApiKey',
  'x-goog-api-key',
  'privateKey',
  'webhookSecret',
  'botToken',
  'webhookUrl',
  'headerValue',
  'ciphertext',
  'authTag',
  'nonce',
  'encryptionKey',
  'CREDENTIAL_ENCRYPTION_KEYS',
  'databaseUrl',
  'valkeyUrl',
  'DATABASE_URL',
  'VALKEY_URL',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.tokenHash',
  '*.secret',
  '*.apiKey',
  '*.geminiApiKey',
  '*.groqApiKey',
  '*.x-goog-api-key',
  '*.privateKey',
  '*.webhookSecret',
  '*.botToken',
  '*.webhookUrl',
  '*.headerValue',
  '*.ciphertext',
  '*.authTag',
  '*.nonce',
  '*.encryptionKey',
  '*.CREDENTIAL_ENCRYPTION_KEYS',
  '*.authorization',
  '*.cookie',
  '*.databaseUrl',
  '*.valkeyUrl',
];

export function createLogger(options: CreateLoggerOptions): Logger {
  const loggerOptions: LoggerOptions = {
    level: options.level ?? 'info',
    base: {
      service: options.service,
    },
    redact: {
      paths: REDACTED_PATHS,
      censor: '[REDACTED]',
    },
    formatters: {
      log(obj) {
        return sanitizeLogValue(obj) as Record<string, unknown>;
      },
    },
    serializers: {
      err(err) {
        return sanitizeLogValue(err) as Record<string, unknown>;
      },
      error(err) {
        return sanitizeLogValue(err) as Record<string, unknown>;
      },
    },
    mixin() {
      const span = trace.getActiveSpan();
      if (!span) return {};
      const ctx = span.spanContext();
      if (!ctx || ctx.traceId === '00000000000000000000000000000000') {
        return {};
      }
      return {
        traceId: ctx.traceId,
        spanId: ctx.spanId,
      };
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  if (options.destination) {
    return pino(loggerOptions, options.destination);
  }

  if (options.pretty) {
    loggerOptions.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname',
      },
    };
  }

  return pino(loggerOptions);
}

export type { Logger };
