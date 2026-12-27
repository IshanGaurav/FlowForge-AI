import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { Logger } from '@flowforge/telemetry';
import { SanitizedHttpExceptionFilter } from './common/filters/http-exception.filter';
import { RequestLoggingInterceptor } from './common/interceptors/request-logging.interceptor';
import type { ApiConfig } from './config/env';
import { MetricsService } from './metrics/metrics.service';

export function configureApiApp(app: INestApplication, config: ApiConfig, logger: Logger): void {
  // Reject oversized JSON bodies (> 256 KiB) before JSON.parse while preserving rawBody support.
  const expressApp = app as Partial<NestExpressApplication>;
  if (typeof expressApp.useBodyParser === 'function') {
    expressApp.useBodyParser('json', { limit: 262_144 });
  }
  app.setGlobalPrefix('api/v1');
  app.use(helmet());
  app.use(cookieParser());

  const allowedOrigins = new Set(config.corsAllowedOrigins);
  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      // Allow non-browser clients without Origin header (curl, server-to-server health probes).
      if (!origin) {
        callback(null, true);
        return;
      }

      if (allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }

      // Disallow without throwing a 500 error.
      callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Request-Id',
      'X-CSRF-Token',
      'Idempotency-Key',
      'traceparent',
    ],
    exposedHeaders: ['X-Request-Id', 'X-Trace-Id', 'Retry-After'],
    credentials: true,
    maxAge: 600,
  });

  let metricsService: MetricsService | undefined;
  try {
    metricsService = app.get(MetricsService, { strict: false });
  } catch {
    metricsService = undefined;
  }
  app.useGlobalFilters(new SanitizedHttpExceptionFilter(logger));
  app.useGlobalInterceptors(new RequestLoggingInterceptor(logger, metricsService?.metrics));
  app.enableShutdownHooks();

  const swaggerConfig = new DocumentBuilder()
    .setTitle('FlowForge AI API')
    .setDescription(
      'FlowForge AI Phase 6 API: Auth, Multi-Tenancy, RBAC, Visual Workflows, Durable Execution Engine, SSE Streaming, Encrypted Credential Vault, Signed Webhooks, Scheduled Triggers, and External Effect Reconciliation.',
    )
    .setVersion('0.6.0')
    .addTag('Health', 'Process liveness and dependency readiness endpoints')
    .addTag('Auth', 'Account registration, login, logout, and session introspection')
    .addTag('Workspaces', 'Multi-tenant workspace management')
    .addTag('Members', 'Workspace membership and RBAC role management')
    .addTag('Workflows', 'Workflow drafts, DAG validation, templates, and immutable publishing')
    .addTag('Credentials', 'Encrypted write-only workspace credential management')
    .addTag('Triggers', 'Webhook and UTC cron schedule triggers bound to published versions')
    .addTag('Webhooks', 'Cryptographically authenticated public webhook ingestion')
    .addTag(
      'Executions',
      'Durable runs, SSE streaming, cancellation, rerun, and effect reconciliation',
    )
    .addCookieAuth(config.sessionCookieName)
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api/docs', app, document, {
    jsonDocumentUrl: 'api/docs-json',
    swaggerOptions: {
      persistAuthorization: false,
    },
  });
}
