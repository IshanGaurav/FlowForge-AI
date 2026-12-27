import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import Redis from 'ioredis';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { WORKFLOW_TEMPLATES } from '@flowforge/contracts';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { configureApiApp } from '../app.factory';
import { AppModule } from '../app.module';
import { loadApiEnv } from '../config/env';

const TRUSTED_ORIGIN = 'http://localhost:3000';

interface TestSession {
  userId: string;
  email: string;
  workspaceId: string;
  cookie: string;
  csrfToken: string;
}

function getCookie(setCookie: string[] | string | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const match = list.find((item) => item.startsWith('ff_session='));
  if (!match) throw new Error('Missing ff_session cookie');
  return match.split(';', 1)[0]!;
}

describe('Phase 7 AI Policy, Providers, Quotas, LLM Credentials & RBAC API (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let redis: Redis;
  const userIds: string[] = [];
  const workspaceIds: string[] = [];

  async function registerUser(prefix: string): Promise<TestSession> {
    const email = createTestEmail(prefix);
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, password: 'StrongTestPassword!2026', workspaceName: `${prefix} WS` })
      .expect(201);
    userIds.push(res.body.user.id);
    workspaceIds.push(res.body.workspaces[0].id);
    return {
      userId: res.body.user.id,
      email,
      workspaceId: res.body.workspaces[0].id,
      cookie: getCookie(res.headers['set-cookie']),
      csrfToken: res.body.csrfToken,
    };
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    const testKey = randomBytes(32).toString('base64');
    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      CREDENTIAL_ENCRYPTION_KEY_VERSION: 'v1',
      CREDENTIAL_ENCRYPTION_KEYS: `v1:${testKey}`,
      AI_HOSTED_PROVIDERS_ENABLED: 'false',
      OLLAMA_ENABLED: 'false',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: '200',
      AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: '200',
    });

    prisma = createPrismaClient(config.databaseUrl);
    redis = new Redis(config.valkeyUrl);

    app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
    configureApiApp(app, config, createLogger({ service: 'phase7-api-it', level: 'silent' }));
    await app.init();
  });

  afterAll(async () => {
    if (workspaceIds.length > 0) {
      await prisma.workflowRun.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.workflow.updateMany({
        where: { workspaceId: { in: workspaceIds } },
        data: { activeVersionId: null },
      });
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app.close();
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('enforces OWNER RBAC on AI policy updates, exposes zero-cost provider status, and rejects disabled hosted runs', async () => {
    const owner = await registerUser('p7-owner');
    const viewer = await registerUser('p7-viewer');

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ email: viewer.email, role: 'VIEWER' })
      .expect(201);

    // Both can read provider status & usage
    const provRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/ai/providers`)
      .set('Cookie', viewer.cookie)
      .expect(200);
    expect(provRes.body.liveWritePolicy).toBe('LIVE_WRITE_APPROVAL_REQUIRED');
    const mockProv = provRes.body.providers.find(
      (p: { provider: string }) => p.provider === 'mock',
    );
    const geminiProv = provRes.body.providers.find(
      (p: { provider: string }) => p.provider === 'gemini',
    );
    expect(mockProv.effectiveStatus).toBe('mock_ready');
    expect(geminiProv.effectiveStatus).toBe('disabled_by_server');

    // Viewer cannot PATCH policy
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/ai/policy`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', viewer.cookie)
      .set('X-CSRF-Token', viewer.csrfToken)
      .send({ maxRequestsPerHour: 10 })
      .expect(403);

    // Owner updates policy
    const patched = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/ai/policy`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ maxRequestsPerHour: 25, maxStepsPerAgent: 5 })
      .expect(200);
    expect(patched.body.maxRequestsPerHour).toBe(25);
    expect(patched.body.maxStepsPerAgent).toBe(5);

    // Usage endpoint returns real numbers
    const usage = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/ai/usage`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(usage.body.workspace.maxRequests).toBe(25);

    // Store optional GEMINI_API_KEY in encrypted vault (never returned!)
    const syntheticGeminiKey = 'flowforge-test-placeholder-not-a-real-key';
    const credRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        type: 'GEMINI_API_KEY',
        label: 'Test Gemini Key',
        isFixture: false,
        secret: { apiKey: syntheticGeminiKey },
      })
      .expect(201);
    expect(JSON.stringify(credRes.body)).not.toContain(syntheticGeminiKey);

    // Connection test does NOT fake connected when hosted providers are disabled
    const testRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/credentials/${credRes.body.id}/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    expect(testRes.body.status).toBe('unsupported_live_check');

    // Pre-flight rejects running hosted Gemini workflow when server gate is off
    const geminiWf = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        name: 'Hosted Gemini Test',
        draftDefinition: {
          schemaVersion: 1,
          nodes: [
            { id: 'start', type: 'manualTrigger', config: {} },
            {
              id: 'agent',
              type: 'aiAgent',
              config: {
                provider: 'gemini',
                model: 'gemini-2.5-flash',
                instructions: 'Summarize.',
                maxSteps: 2,
                credentialRef: credRes.body.id,
              },
            },
            { id: 'end', type: 'output', config: {} },
          ],
          edges: [
            { from: 'start', to: 'agent', port: 'default' },
            { from: 'agent', to: 'end', port: 'default' },
          ],
        },
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${geminiWf.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(201);

    const runReject = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${geminiWf.body.id}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: {} })
      .expect(422);
    expect(JSON.stringify(runReject.body)).toContain('AI_PROVIDER_DISABLED_BY_SERVER');

    // Mock template runs cleanly (HTTP 202)
    const mockTpl = WORKFLOW_TEMPLATES.find((t) => t.id === 'ai-github-issue-triage')!;
    const mockWf = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'Mock Triage WF', draftDefinition: mockTpl.definition })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${mockWf.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${mockWf.body.id}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        input: { repository: 'acme-org/flowforge-demo', title: 'Crash 500', body: 'Bug report' },
      })
      .expect(202);
  });
});
