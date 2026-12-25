import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { LivenessResponseSchema, ReadinessResponseSchema } from '@flowforge/contracts';
import { createLogger } from '@flowforge/telemetry';
import { loadWorkspaceEnv } from '@flowforge/test-utils';
import { configureApiApp } from '../app.factory';
import { AppModule } from '../app.module';
import { loadApiEnv } from '../config/env';

describe('API live integration (PostgreSQL + Valkey)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    loadWorkspaceEnv();
    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    });

    app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
    configureApiApp(app, config, createLogger({ service: 'api-integration', level: 'silent' }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves live liveness, readiness, CORS headers, and OpenAPI JSON', async () => {
    const liveRes = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set('Origin', 'http://localhost:3000')
      .expect(200);

    expect(liveRes.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(LivenessResponseSchema.safeParse(liveRes.body).success).toBe(true);

    const blockedCors = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set('Origin', 'http://untrusted-origin.example')
      .expect(200);

    expect(blockedCors.headers['access-control-allow-origin']).toBeUndefined();

    const readyRes = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(200);
    const readiness = ReadinessResponseSchema.parse(readyRes.body);
    expect(readiness.status).toBe('ready');
    expect(readiness.dependencies.postgres.status).toBe('up');
    expect(readiness.dependencies.valkey.status).toBe('up');

    const docsRes = await request(app.getHttpServer()).get('/api/docs-json').expect(200);
    expect(docsRes.body.openapi).toBeDefined();
    expect(docsRes.body.paths).toHaveProperty('/api/v1/health/live');
    expect(docsRes.body.paths).toHaveProperty('/api/v1/health/ready');
  });
});
