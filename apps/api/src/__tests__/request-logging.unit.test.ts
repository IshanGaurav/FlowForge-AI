import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ApiErrorEnvelopeSchema } from '@flowforge/contracts';
import type { Logger } from '@flowforge/telemetry';
import { configureApiApp } from '../app.factory';
import { AppModule } from '../app.module';
import { getSafeRequestPath } from '../common/http/request-path';
import type { ApiConfig } from '../config/env';
import { DatabaseService } from '../infrastructure/database/database.service';
import { ValkeyService } from '../infrastructure/queue/valkey.service';

describe('HTTP request path sanitization', () => {
  it('strips query parameters, fragments, and embedded credentials', () => {
    expect(
      getSafeRequestPath({
        originalUrl: '/api/v1/health/live?token=secret_tok_123&password=pw_456#section',
      }),
    ).toBe('/api/v1/health/live');

    expect(
      getSafeRequestPath({
        url: '/api/v1/proxy/https://admin:superpass@example.local/data?key=abc',
      }),
    ).toBe('/api/v1/proxy/https://[REDACTED]@example.local/data');

    expect(getSafeRequestPath({ originalUrl: '/api/v1/auth/Bearer tok_secret_value' })).toBe(
      '/api/v1/auth/Bearer [REDACTED]',
    );

    expect(getSafeRequestPath({})).toBe('/');
    expect(getSafeRequestPath({ originalUrl: `/${'a'.repeat(400)}` }).length).toBe(256);
  });
});

describe('HTTP request logging & middleware routing (unit)', () => {
  let app: INestApplication;
  const infoSpy = vi.fn();
  const errorSpy = vi.fn();

  const mockLogger = {
    info: infoSpy,
    error: errorSpy,
    warn: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;

  const testConfig: ApiConfig = {
    nodeEnv: 'test',
    logLevel: 'info',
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
        checkHealth: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
        onModuleDestroy: vi.fn(),
      })
      .overrideProvider(ValkeyService)
      .useValue({
        checkHealth: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
        onModuleDestroy: vi.fn(),
      })
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApiApp(app, testConfig, mockLogger);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('logs only sanitized path and never logs query secrets or authorization headers', async () => {
    infoSpy.mockClear();

    const response = await request(app.getHttpServer())
      .get('/api/v1/health/live?token=secret_tok_123&password=pw_456&apiKey=key_789')
      .set('Authorization', 'Bearer super_secret_jwt')
      .set('Cookie', 'ff_session=secret_cookie_val')
      .set('X-CSRF-Token', 'secret_csrf_token_999')
      .set('x-request-id', 'req-log-sanitize-01')
      .expect(200);

    expect(response.headers['x-request-id']).toBe('req-log-sanitize-01');
    expect(infoSpy).toHaveBeenCalledTimes(1);

    const [payload] = infoSpy.mock.calls[0] as [Record<string, unknown>];
    expect(payload).toMatchObject({
      event: 'http_request',
      requestId: 'req-log-sanitize-01',
      method: 'GET',
      path: '/api/v1/health/live',
      statusCode: 200,
    });

    const serialized = JSON.stringify(infoSpy.mock.calls);
    expect(serialized).not.toContain('secret_tok_123');
    expect(serialized).not.toContain('pw_456');
    expect(serialized).not.toContain('key_789');
    expect(serialized).not.toContain('super_secret_jwt');
    expect(serialized).not.toContain('secret_cookie_val');
    expect(serialized).not.toContain('secret_csrf_token_999');
  });

  it('applies correlation ID middleware on unknown /api/v1 routes and strips query secrets from errors', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/does/not/exist?token=secret_err_tok')
      .set('x-request-id', 'req-404-wildcard-01')
      .expect(404);

    expect(response.headers['x-request-id']).toBe('req-404-wildcard-01');
    const parsed = ApiErrorEnvelopeSchema.parse(response.body);
    expect(parsed.error.code).toBe('NOT_FOUND');
    expect(parsed.error.requestId).toBe('req-404-wildcard-01');
    expect(JSON.stringify(response.body)).not.toContain('secret_err_tok');
  });
});
