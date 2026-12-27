import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { NestFactory } from '@nestjs/core';
import { createLogger, initTelemetry, sanitizeErrorMessage } from '@flowforge/telemetry';
import { configureApiApp } from './app.factory';
import { AppModule } from './app.module';
import { loadApiEnv } from './config/env';

function loadRootEnv(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '..', '..', '.env'),
    resolve(__dirname, '..', '..', '..', '.env'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      dotenv.config({ path: candidate, override: false, quiet: true });
      break;
    }
  }
}

async function bootstrap(): Promise<void> {
  loadRootEnv();
  const config = loadApiEnv(process.env);
  const telemetry = initTelemetry({
    serviceName: '@flowforge/api',
    serviceVersion: '0.9.0',
    enabled: config.otelEnabled,
    otlpEndpoint: config.otelExporterEndpoint,
    sampleRatio: config.otelSampleRatio,
  });
  const logger = createLogger({
    service: '@flowforge/api',
    level: config.logLevel,
    pretty: config.nodeEnv === 'development',
  });

  const app = await NestFactory.create(AppModule.forRoot(config), {
    logger: ['error', 'warn'],
    rawBody: true,
  });

  configureApiApp(app, config, logger);

  await app.listen(config.port, config.host);

  logger.info(
    {
      event: 'api_started',
      host: config.host,
      port: config.port,
      nodeEnv: config.nodeEnv,
      docsPath: '/api/docs',
    },
    'FlowForge AI API is listening',
  );

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    logger.info({ event: 'api_shutdown_initiated', signal }, 'Shutting down FlowForge AI API');
    try {
      await app.close();
      await telemetry.shutdown();
      logger.info({ event: 'api_shutdown_complete' }, 'FlowForge AI API stopped cleanly');
      process.exit(0);
    } catch (error) {
      logger.error(
        { event: 'api_shutdown_error', errorMessage: sanitizeErrorMessage(error) },
        'Error during API shutdown',
      );
      process.exit(1);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

bootstrap().catch((error: unknown) => {
  const message =
    error instanceof Error && error.name === 'EnvValidationError'
      ? error.message
      : sanitizeErrorMessage(error, 'Failed to start FlowForge AI API');
  console.error(message);
  process.exit(1);
});
