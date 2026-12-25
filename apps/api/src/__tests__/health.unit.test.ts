import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  ApiErrorEnvelopeSchema,
  LivenessResponseSchema,
  ReadinessResponseSchema,
} from '@flowforge/contracts';
import { createLogger } from '@flowforge/telemetry';
import { configureApiApp } from '../app.factory';
import { AppModule } from '../app.module';
import type { ApiConfig } from '../config/env';
import { DatabaseService } from '../infrastructure/database/database.service';
import { ValkeyService } from '../infrastructure/queue/valkey.service';

describe('API Health Endpoints (unit)', () => {
  let app: INestApplication;
  const mockDbCheck = vi.fn();
  const mockValkeyCheck = vi.fn();

  const testConfig: ApiConfig = {
    nodeEnv: 'test',
    logLevel: 'silent',
    host: '127.0.0.1',
    port: 4000,
    databaseUrl: 'postgresql://test:test@127.0.0.1:5432/test_db',
    valkeyUrl: 'redis://127.0.0.1:6379',
    corsAllowedOrigins: ['http://localhost:3000'],
    healthCheckTimeoutMs: 1000,
    csrfSecret: 'unit_test_csrf_secret_at_least_32_chars_long',
    sessionCookieName: 'ff_session',
    sessionTtlHours: 24,
    sessionCookieSecure: false,
    authRateLimitWindowSeconds: 60,
    authLoginMaxAttemptsPerIp: 20,
    authLoginMaxAttemptsPerAccount: 10,
    authRegisterMaxAttemptsPerIp: 10,
    argon2MemoryKib: 19456,
    argon2TimeCost: 2,
    argon2Parallelism: 1,
    argon2MaxConcurrency: 4,
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(testConfig)],
    })
      .overrideProvider(DatabaseService)
      .useValue({
        checkHealth: mockDbCheck,
        onModuleDestroy: vi.fn(),
      })
      .overrideProvider(ValkeyService)
      .useValue({
        checkHealth: mockValkeyCheck,
        onModuleDestroy: vi.fn(),
      })
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApiApp(app, testConfig, createLogger({ service: 'api-test', level: 'silent' }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 200 and echoes a valid correlation ID on /api/v1/health/live', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set('x-request-id', 'req-unit-test-0001')
      .expect(200);

    expect(response.headers['x-request-id']).toBe('req-unit-test-0001');
    const parsed = LivenessResponseSchema.safeParse(response.body);
    expect(parsed.success).toBe(true);
  });

  it('returns 200 ready when both PostgreSQL and Valkey are up', async () => {
    mockDbCheck.mockResolvedValueOnce({ status: 'up', latencyMs: 2 });
    mockValkeyCheck.mockResolvedValueOnce({ status: 'up', latencyMs: 1 });

    const response = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(200);
    const parsed = ReadinessResponseSchema.parse(response.body);
    expect(parsed.status).toBe('ready');
    expect(parsed.dependencies.postgres.status).toBe('up');
    expect(parsed.dependencies.valkey.status).toBe('up');
  });

  it('returns 503 unavailable when PostgreSQL is down without leaking internals', async () => {
    mockDbCheck.mockResolvedValueOnce({
      status: 'down',
      latencyMs: 1001,
      message: 'PostgreSQL is unreachable or timed out',
    });
    mockValkeyCheck.mockResolvedValueOnce({ status: 'up', latencyMs: 1 });

    const response = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(503);
    const parsed = ReadinessResponseSchema.parse(response.body);
    expect(parsed.status).toBe('unavailable');
    expect(parsed.dependencies.postgres.status).toBe('down');
    expect(JSON.stringify(response.body)).not.toContain('DATABASE_URL');
    expect(JSON.stringify(response.body)).not.toContain('test:test');
  });

  it('returns 503 unavailable when Valkey is down', async () => {
    mockDbCheck.mockResolvedValueOnce({ status: 'up', latencyMs: 2 });
    mockValkeyCheck.mockResolvedValueOnce({
      status: 'down',
      latencyMs: 500,
      message: 'Valkey is unreachable or timed out',
    });

    const response = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(503);
    const parsed = ReadinessResponseSchema.parse(response.body);
    expect(parsed.status).toBe('unavailable');
    expect(parsed.dependencies.valkey.status).toBe('down');
  });

  it('returns sanitized ApiErrorEnvelope for unknown routes', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/nonexistent').expect(404);
    const parsed = ApiErrorEnvelopeSchema.parse(response.body);
    expect(parsed.error.code).toBe('NOT_FOUND');
    expect(parsed.error.requestId.length).toBeGreaterThanOrEqual(8);
  });
});
