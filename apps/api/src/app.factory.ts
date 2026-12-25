import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { Logger } from '@flowforge/telemetry';
import { SanitizedHttpExceptionFilter } from './common/filters/http-exception.filter';
import { RequestLoggingInterceptor } from './common/interceptors/request-logging.interceptor';
import type { ApiConfig } from './config/env';

export function configureApiApp(app: INestApplication, config: ApiConfig, logger: Logger): void {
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
    ],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    credentials: true,
    maxAge: 600,
  });

  app.useGlobalFilters(new SanitizedHttpExceptionFilter(logger));
  app.useGlobalInterceptors(new RequestLoggingInterceptor(logger));
  app.enableShutdownHooks();

  const swaggerConfig = new DocumentBuilder()
    .setTitle('FlowForge AI API')
    .setDescription(
      'FlowForge AI Phase 3 API: Authentication, Sessions, CSRF, Multi-Tenancy, RBAC, Workflow Management, and DAG Validation.',
    )
    .setVersion('0.2.0')
    .addTag('Health', 'Process liveness and dependency readiness endpoints')
    .addTag('Auth', 'Account registration, login, logout, and session introspection')
    .addTag('Workspaces', 'Multi-tenant workspace management')
    .addTag('Members', 'Workspace membership and RBAC role management')
    .addTag('Workflows', 'Workflow drafts, DAG validation, and immutable version publishing')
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
