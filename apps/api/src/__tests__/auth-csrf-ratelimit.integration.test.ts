import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import Redis from 'ioredis';
import request from 'supertest';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { configureApiApp } from '../app.factory';
import { AppModule } from '../app.module';
import { hashSessionToken } from '../auth/session.service';
import { loadApiEnv } from '../config/env';

const TRUSTED_ORIGIN = 'http://localhost:3000';

function extractCookieValue(setCookie: string[] | string | undefined, name: string): string | null {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const header of list) {
    if (header.startsWith(`${name}=`)) {
      const value = header.slice(name.length + 1).split(';', 1)[0];
      return value ?? null;
    }
  }
  return null;
}

describe('Auth, Sessions, CSRF & Rate Limiting (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let redis: Redis;
  const cookieName = 'ff_session';
  const createdUserIds: string[] = [];
  const createdWorkspaceIds: string[] = [];

  beforeAll(async () => {
    loadWorkspaceEnv();
    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_ACCOUNT: '3',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: '100',
      AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: '100',
    });

    prisma = createPrismaClient(config.databaseUrl);
    redis = new Redis(config.valkeyUrl);

    app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
    configureApiApp(app, config, createLogger({ service: 'auth-it', level: 'silent' }));
    await app.init();
  });

  afterAll(async () => {
    if (createdWorkspaceIds.length > 0) {
      await prisma.workflow.updateMany({
        where: { workspaceId: { in: createdWorkspaceIds } },
        data: { activeVersionId: null },
      });
      await prisma.workspace.deleteMany({ where: { id: { in: createdWorkspaceIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    const keys = await redis.keys('ff:rl:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    redis.disconnect();
    await prisma.$disconnect();
    await app.close();
  });

  it('registers, hashes password & session token, rejects duplicate email, and enforces Origin/CSRF/reload/logout', async () => {
    const email = createTestEmail('auth-flow');
    const mixedCaseEmail = `  ${email.toUpperCase()}  `;
    const password = 'StrongTestPassword!2026';

    // Untrusted, null, and stripped-header browser origins rejected on register & login
    for (const path of ['/api/v1/auth/register', '/api/v1/auth/login']) {
      await request(app.getHttpServer())
        .post(path)
        .set('Origin', 'http://evil.example')
        .send({ email, password })
        .expect(403);

      await request(app.getHttpServer())
        .post(path)
        .set('Origin', 'null')
        .send({ email, password })
        .expect(403);

      await request(app.getHttpServer())
        .post(path)
        .set('Sec-Fetch-Mode', 'navigate')
        .send({ email, password })
        .expect(403);

      await request(app.getHttpServer())
        .post(path)
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(`email=${encodeURIComponent(email)}&password=${encodeURIComponent(password)}`)
        .expect(403);
    }

    // Valid registration
    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: mixedCaseEmail, password, workspaceName: 'Auth Test WS' })
      .expect(201);

    createdUserIds.push(regRes.body.user.id);
    createdWorkspaceIds.push(regRes.body.workspaces[0].id);

    expect(regRes.body.user.email).toBe(email);
    expect(regRes.body.user).not.toHaveProperty('passwordHash');
    expect(regRes.body.workspaces[0].role).toBe('OWNER');

    const regCookie = extractCookieValue(regRes.headers['set-cookie'], cookieName);
    expect(regCookie).toBeTruthy();
    const regCsrf = regRes.body.csrfToken as string;

    // Session persisted ONLY as SHA-256 hash
    const dbSession = await prisma.session.findUnique({
      where: { tokenHash: hashSessionToken(regCookie!) },
    });
    expect(dbSession).not.toBeNull();
    expect(dbSession!.tokenHash).not.toBe(regCookie);

    // Register a second active user to test cross-active-session CSRF rejection
    const userBRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: createTestEmail('auth-b'), password, workspaceName: 'Auth Test WS B' })
      .expect(201);
    createdUserIds.push(userBRes.body.user.id);
    createdWorkspaceIds.push(userBRes.body.workspaces[0].id);
    const userBCsrf = userBRes.body.csrfToken as string;

    // Duplicate normalized email rejected safely
    const dupRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: email.toUpperCase(), password })
      .expect(409);
    expect(JSON.stringify(dupRes.body)).not.toContain('passwordHash');

    // Placeholder / locked dev account hash rejected with generic 401
    const lockedRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: 'dev-owner@flowforge.local', password })
      .expect(401);
    expect(lockedRes.body.error.message).toBe('Invalid email or password.');

    // Wrong password yields same generic 401
    const wrongRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, password: 'WrongPassword!2026' })
      .expect(401);
    expect(wrongRes.body.error.message).toBe('Invalid email or password.');

    // Login rotates session token (previous cookie becomes invalid)
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', `${cookieName}=${regCookie}`)
      .send({ email, password })
      .expect(200);

    const loginCookie = extractCookieValue(loginRes.headers['set-cookie'], cookieName);
    const loginCsrf = loginRes.body.csrfToken as string;
    expect(loginCookie).toBeTruthy();
    expect(loginCookie).not.toBe(regCookie);

    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', `${cookieName}=${regCookie}`)
      .expect(401);

    // Simulated frontend reload: GET /auth/me with only cookie restores session + valid CSRF token
    const reloadRes = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .expect(200);
    expect(reloadRes.body.user.id).toBe(regRes.body.user.id);
    expect(reloadRes.body.csrfToken).toBe(loginCsrf);

    const reloadedWs = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .set('X-CSRF-Token', reloadRes.body.csrfToken)
      .send({ name: 'Reload Verified WS' })
      .expect(201);
    createdWorkspaceIds.push(reloadedWs.body.id);

    // Cookie-authenticated unsafe request without Origin/Referer rejected
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .set('X-CSRF-Token', loginCsrf)
      .expect(403);

    // CSRF checks on logout
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .expect(403);

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .set('X-CSRF-Token', regCsrf) // rotated-away session token
      .expect(403);

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .set('X-CSRF-Token', userBCsrf) // another active user's CSRF token
      .expect(403);

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .set('X-CSRF-Token', 'completely-wrong-csrf-token')
      .expect(403);

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .set('X-CSRF-Token', loginCsrf)
      .expect(200);

    // Revoked session rejected
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', `${cookieName}=${loginCookie}`)
      .expect(401);

    // Expired session rejected
    const expiredRaw = `expired-${randomUUID()}-token-entropy-padding-000`;
    await prisma.session.create({
      data: {
        userId: regRes.body.user.id,
        tokenHash: hashSessionToken(expiredRaw),
        expiresAt: new Date(Date.now() - 10_000),
      },
    });
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', `${cookieName}=${expiredRaw}`)
      .expect(401);
  });

  it('enforces Valkey login account rate limiting with HTTP 429 and Retry-After', async () => {
    const email = createTestEmail('ratelimit');
    for (let i = 0; i < 3; i += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Origin', TRUSTED_ORIGIN)
        .send({ email, password: 'WrongPassword!1234' })
        .expect(401);
    }

    const blocked = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, password: 'WrongPassword!1234' })
      .expect(429);

    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
  });
});
