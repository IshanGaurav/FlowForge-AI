import 'reflect-metadata';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { AddressInfo } from 'node:net';
import Redis from 'ioredis';
import request from 'supertest';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { configureApiApp } from '../app.factory';
import { AppModule } from '../app.module';
import { loadApiEnv } from '../config/env';
import { RunsSseService } from '../runs/runs-sse.service';

const TRUSTED_ORIGIN = 'http://localhost:3000';

interface TestSession {
  userId: string;
  email: string;
  workspaceId: string;
  cookie: string;
  csrfToken: string;
}

interface ParsedSseEvent {
  id: string | null;
  event: string;
  data: string;
}

function getCookie(setCookie: string[] | string | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const match = list.find((item) => item.startsWith('ff_session='));
  if (!match) {
    throw new Error('Missing ff_session cookie');
  }
  return match.split(';', 1)[0]!;
}

function parseSseChunk(buffer: string): { events: ParsedSseEvent[]; rest: string } {
  const events: ParsedSseEvent[] = [];
  let remaining = buffer;

  while (true) {
    const splitIdx = remaining.indexOf('\n\n');
    if (splitIdx === -1) break;
    const rawBlock = remaining.slice(0, splitIdx);
    remaining = remaining.slice(splitIdx + 2);

    const lines = rawBlock.split('\n');
    // Skip SSE comment heartbeats (`: heartbeat`)
    if (lines.every((l) => l.trim() === '' || l.startsWith(':'))) {
      continue;
    }

    let id: string | null = null;
    let event = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('id:')) {
        id = line.slice(3).trim();
      } else if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }

    if (dataLines.length > 0) {
      events.push({ id, event, data: dataLines.join('\n') });
    }
  }

  return { events, rest: remaining };
}

function openSseStream(
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
): Promise<{
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  events: ParsedSseEvent[];
  waitFor: (predicate: (events: ParsedSseEvent[]) => boolean, timeoutMs?: number) => Promise<void>;
  waitForEnd: (timeoutMs?: number) => Promise<void>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: 'GET',
        headers,
      },
      (res) => {
        const events: ParsedSseEvent[] = [];
        let buffer = '';
        let ended = false;
        const waiters: Array<() => void> = [];

        const notify = () => {
          const pending = [...waiters];
          waiters.length = 0;
          for (const fn of pending) fn();
        };

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          const parsed = parseSseChunk(buffer);
          buffer = parsed.rest;
          if (parsed.events.length > 0) {
            events.push(...parsed.events);
            notify();
          }
        });
        res.on('end', () => {
          ended = true;
          notify();
        });
        res.on('close', () => {
          ended = true;
          notify();
        });

        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          events,
          waitFor: async (predicate, timeoutMs = 5000) => {
            const deadline = Date.now() + timeoutMs;
            while (!predicate(events)) {
              if (ended) break;
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                throw new Error(
                  `Timed out waiting for SSE condition. Received ${events.length} event(s): ${events.map((e) => `${e.event}:${e.id ?? '-'}`).join(', ')}`,
                );
              }
              await new Promise<void>((r) => {
                const timer = setTimeout(r, Math.min(remaining, 100));
                waiters.push(() => {
                  clearTimeout(timer);
                  r();
                });
              });
            }
            if (!predicate(events)) {
              throw new Error(
                `SSE stream closed before condition met. Received: ${events.map((e) => `${e.event}:${e.id ?? '-'}`).join(', ')}`,
              );
            }
          },
          waitForEnd: async (timeoutMs = 5000) => {
            const deadline = Date.now() + timeoutMs;
            while (!ended) {
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                throw new Error('Timed out waiting for SSE stream to end.');
              }
              await new Promise<void>((r) => {
                const timer = setTimeout(r, Math.min(remaining, 100));
                waiters.push(() => {
                  clearTimeout(timer);
                  r();
                });
              });
            }
          },
          close: () => {
            req.destroy();
          },
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const DEF_V1 = {
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'manualTrigger', config: { description: 'v1 trigger' } },
    { id: 'tx', type: 'transform', config: { fields: { ver: 'v1' } } },
    { id: 'end', type: 'output', config: { label: 'out' } },
  ],
  edges: [
    { from: 'start', to: 'tx', port: 'default' },
    { from: 'tx', to: 'end', port: 'default' },
  ],
};

const LAYOUT_V1 = {
  schemaVersion: 1,
  nodes: {
    start: { x: 40, y: 120 },
    tx: { x: 320, y: 120 },
    end: { x: 600, y: 120 },
  },
  viewport: { x: 0, y: 0, zoom: 1 },
};

const LAYOUT_V1_MOVED = {
  schemaVersion: 1,
  nodes: {
    start: { x: 100, y: 260 },
    tx: { x: 420, y: 310 },
    end: { x: 740, y: 240 },
  },
};

const DEF_V2 = {
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'manualTrigger', config: { description: 'v2 trigger' } },
    { id: 'tx_v2', type: 'transform', config: { fields: { ver: 'v2' } } },
    { id: 'end', type: 'output', config: { label: 'out-v2' } },
  ],
  edges: [
    { from: 'start', to: 'tx_v2', port: 'default' },
    { from: 'tx_v2', to: 'end', port: 'default' },
  ],
};

const LAYOUT_V2 = {
  schemaVersion: 1,
  nodes: {
    start: { x: 60, y: 80 },
    tx_v2: { x: 340, y: 180 },
    end: { x: 620, y: 80 },
  },
};

describe('Phase 5: Layout Separation, Dashboard Rollups & Live SSE Streaming (integration)', () => {
  let app: INestApplication;
  let baseUrl: string;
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
    const config = loadApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SESSION_COOKIE_SECURE: 'false',
      AUTH_LOGIN_MAX_ATTEMPTS_PER_IP: '200',
      AUTH_REGISTER_MAX_ATTEMPTS_PER_IP: '200',
      SSE_POLL_INTERVAL_MS: '100',
      SSE_HEARTBEAT_INTERVAL_MS: '5000',
      SSE_REAUTH_INTERVAL_MS: '200',
      SSE_MAX_LIFETIME_MS: '60000',
      SSE_MAX_CONCURRENT_PER_USER: '2',
      SSE_BATCH_SIZE: '2',
    });

    prisma = createPrismaClient(config.databaseUrl);
    redis = new Redis(config.valkeyUrl);

    app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
    configureApiApp(app, config, createLogger({ service: 'phase5-it', level: 'silent' }));
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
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
    const keys = await redis.keys('ff:rl:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await app.close();
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('keeps SHA-256 digest invariant across layout-only edits, enforces 409 & VIEWER 403, and preserves historical version snapshots on runs', async () => {
    const owner = await registerUser('p5-layout-owner');
    const other = await registerUser('p5-layout-other');
    const viewer = await registerUser('p5-layout-viewer');

    // Add viewer to owner's workspace.
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ email: viewer.email, role: 'VIEWER' })
      .expect(201);

    // Create workflow without layout (legacy null-layout compatibility).
    const legacyWf = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'Legacy No Layout', draftDefinition: DEF_V1 })
      .expect(201);
    expect(legacyWf.body.draftLayout).toBeNull();

    // Update with layout and publish v1.
    const updated1 = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1, draftLayout: LAYOUT_V1 })
      .expect(200);
    expect(updated1.body.draftLayout.nodes.start).toEqual({ x: 40, y: 120 });

    const pub1 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 2 })
      .expect(201);
    const v1Digest = pub1.body.version.digest as string;
    const v1Id = pub1.body.version.id as string;

    // Move nodes ONLY (identical executable definition), publish v2 -> digest MUST match v1.
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 2, draftLayout: LAYOUT_V1_MOVED })
      .expect(200);

    const pub2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 3 })
      .expect(201);
    expect(pub2.body.version.digest).toBe(v1Digest);
    expect(pub2.body.version.layout.nodes.start).toEqual({ x: 100, y: 260 });

    // Stale draft revision update returns HTTP 409.
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1, draftLayout: LAYOUT_V1 })
      .expect(409);

    // VIEWER cannot mutate workflow layout (403).
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', viewer.cookie)
      .set('X-CSRF-Token', viewer.csrfToken)
      .send({ expectedDraftRevision: 3, draftLayout: LAYOUT_V1 })
      .expect(403);

    // Cross-workspace version access denied (403).
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}/versions/${v1Id}`)
      .set('Cookie', other.cookie)
      .expect(403);

    // Create a run pinned to v1, then publish v3 with DEF_V2.
    const runRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ workflowVersionId: v1Id, input: { hello: 'world' } })
      .expect(202);
    const runId = runRes.body.run.id as string;

    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 3, draftDefinition: DEF_V2, draftLayout: LAYOUT_V2 })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${legacyWf.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 4 })
      .expect(201);

    // Historical run detail MUST still return v1's immutable definition & layout.
    const runDetail = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/runs/${runId}`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(runDetail.body.workflowVersionNumber).toBe(1);
    expect(
      runDetail.body.workflowVersionDefinition.nodes.some((n: { id: string }) => n.id === 'tx'),
    ).toBe(true);
    expect(
      runDetail.body.workflowVersionDefinition.nodes.some((n: { id: string }) => n.id === 'tx_v2'),
    ).toBe(false);
    expect(runDetail.body.workflowVersionLayout.nodes.start).toEqual({ x: 40, y: 120 });

    // Dashboard summary returns real PostgreSQL counts & recent runs.
    const dash = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/dashboard`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(dash.body.workflowCount).toBe(1);
    expect(dash.body.publishedWorkflowCount).toBe(1);
    expect(dash.body.runCounts.total).toBe(1);
    expect(dash.body.recentRuns).toHaveLength(1);

    // Workflow list status filter & run rollup.
    const pubList = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows?status=published`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(pubList.body.workflows).toHaveLength(1);
    expect(pubList.body.workflows[0].runCount).toBe(1);

    const draftOnlyList = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows?status=draft`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(draftOnlyList.body.workflows).toHaveLength(0);
  });

  it('streams ordered SSE events, honors Last-Event-ID over afterSeq, handles live events, terminal close, revocation, and 429 concurrency bounds', async () => {
    const owner = await registerUser('p5-sse-owner');
    const outsider = await registerUser('p5-sse-outsider');
    const member = await registerUser('p5-sse-member');

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ email: member.email, role: 'VIEWER' })
      .expect(201);

    const wfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ name: 'SSE Live Test', draftDefinition: DEF_V1 })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(201);

    const runRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}/runs`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ input: {} })
      .expect(202);
    const runId = runRes.body.run.id as string;
    const streamPath = `/api/v1/workspaces/${owner.workspaceId}/runs/${runId}/events/stream`;

    // 1. Unauthenticated -> 401
    const unauth = await openSseStream(baseUrl, streamPath, {});
    expect(unauth.statusCode).toBe(401);
    unauth.close();

    // 2. Unauthorized outsider -> 403
    const forbidden = await openSseStream(baseUrl, streamPath, { Cookie: outsider.cookie });
    expect(forbidden.statusCode).toBe(403);
    forbidden.close();

    // 3. Open live stream as owner, verify initial event(s) & headers
    const liveStream = await openSseStream(baseUrl, streamPath, { Cookie: owner.cookie });
    expect(liveStream.statusCode).toBe(200);
    expect(liveStream.headers['content-type']).toContain('text/event-stream');
    expect(liveStream.headers['cache-control']).toContain('no-cache');

    await liveStream.waitFor((evts) => evts.length >= 1);
    expect(liveStream.events[0]!.event).toBe('execution_event');
    expect(liveStream.events[0]!.id).toBe('1');

    const initialAgg = await prisma.executionEvent.aggregate({
      where: { workspaceId: owner.workspaceId, runId },
      _max: { seq: true },
    });
    const baseSeq = initialAgg._max.seq ?? 0;
    const initialIds = Array.from({ length: baseSeq }, (_v, i) => String(i + 1));

    // 4. Commit 3 more durable events (tests multi-batch catch-up with SSE_BATCH_SIZE=2)
    await prisma.executionEvent.createMany({
      data: [
        {
          workspaceId: owner.workspaceId,
          runId,
          seq: baseSeq + 1,
          type: 'TEST_EVT_1',
          payload: { n: 1 },
        },
        {
          workspaceId: owner.workspaceId,
          runId,
          seq: baseSeq + 2,
          type: 'TEST_EVT_2',
          payload: { n: 2 },
        },
        {
          workspaceId: owner.workspaceId,
          runId,
          seq: baseSeq + 3,
          type: 'TEST_EVT_3',
          payload: { n: 3 },
        },
      ],
    });
    const expectedTotal = baseSeq + 3;
    const expectedAllIds = [
      ...initialIds,
      String(baseSeq + 1),
      String(baseSeq + 2),
      String(baseSeq + 3),
    ];
    await liveStream.waitFor(
      (evts) => evts.filter((e) => e.event === 'execution_event').length >= expectedTotal,
    );
    expect(liveStream.events.map((e) => e.id)).toEqual(expectedAllIds);

    // 5. Concurrent stream limit (SSE_MAX_CONCURRENT_PER_USER = 2)
    const secondStream = await openSseStream(baseUrl, streamPath, { Cookie: owner.cookie });
    expect(secondStream.statusCode).toBe(200);
    const thirdStream = await openSseStream(baseUrl, streamPath, { Cookie: owner.cookie });
    expect(thirdStream.statusCode).toBe(429);
    thirdStream.close();
    secondStream.close();

    // 6. Resume with Last-Event-ID=baseSeq+1 overriding afterSeq=0 -> delivers ONLY last 2 events
    await new Promise((r) => setTimeout(r, 100));
    const resumed = await openSseStream(baseUrl, `${streamPath}?afterSeq=0`, {
      Cookie: owner.cookie,
      'Last-Event-ID': String(baseSeq + 1),
    });
    expect(resumed.statusCode).toBe(200);
    await resumed.waitFor((evts) => evts.filter((e) => e.event === 'execution_event').length >= 2);
    expect(resumed.events.map((e) => e.id)).toEqual([String(baseSeq + 2), String(baseSeq + 3)]);
    resumed.close();

    // 7. Membership revocation mid-stream -> access_revoked & close
    const memberStream = await openSseStream(baseUrl, streamPath, { Cookie: member.cookie });
    expect(memberStream.statusCode).toBe(200);
    await memberStream.waitFor((evts) => evts.length >= 1);
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${owner.workspaceId}/members/${member.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    await memberStream.waitFor((evts) => evts.some((e) => e.event === 'access_revoked'));
    await memberStream.waitForEnd();

    // 8. Session revocation mid-stream -> access_revoked & close
    const memberLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: member.email, password: 'StrongTestPassword!2026' })
      .expect(200);
    const freshCookie = getCookie(memberLogin.headers['set-cookie']);
    const freshCsrf = memberLogin.body.csrfToken as string;
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ email: member.email, role: 'VIEWER' })
      .expect(201);
    const memberSessionStream = await openSseStream(baseUrl, streamPath, { Cookie: freshCookie });
    expect(memberSessionStream.statusCode).toBe(200);
    await memberSessionStream.waitFor((evts) => evts.length >= 1);
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', freshCookie)
      .set('X-CSRF-Token', freshCsrf)
      .expect(200);
    await memberSessionStream.waitFor((evts) => evts.some((e) => e.event === 'access_revoked'));
    await memberSessionStream.waitForEnd();

    // 9. Mark run terminal -> liveStream emits run_terminal and closes cleanly
    await prisma.workflowRun.update({
      where: { id: runId },
      data: { status: 'SUCCEEDED', completedAt: new Date() },
    });
    await liveStream.waitFor((evts) => evts.some((e) => e.event === 'run_terminal'));
    await liveStream.waitForEnd();

    // 10. Confirm SSE slot cleanup returned global & per-user counts to 0
    await new Promise((r) => setTimeout(r, 150));
    const sseService = app.get(RunsSseService);
    const counts = sseService.getActiveStreamCounts();
    expect(counts.global).toBe(0);
    expect(counts.byUser.size).toBe(0);

    // 11. Verify APPROVER can read workflows/versions/SSE (200) but cannot PATCH or publish (403)
    const approver = await registerUser('p5-sse-approver');
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/members`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ email: approver.email, role: 'APPROVER' })
      .expect(201);

    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}`)
      .set('Cookie', approver.cookie)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}/versions`)
      .set('Cookie', approver.cookie)
      .expect(200);
    const approverSse = await openSseStream(baseUrl, streamPath, { Cookie: approver.cookie });
    expect(approverSse.statusCode).toBe(200);
    await approverSse.waitFor((evts) => evts.some((e) => e.event === 'run_terminal'));
    await approverSse.waitForEnd();
    approverSse.close();

    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ expectedDraftRevision: 1, draftLayout: LAYOUT_V1 })
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set('X-CSRF-Token', approver.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(403);

    // 12. Archiving workflow rejects subsequent PATCH and publish with 409
    await request(app.getHttpServer())
      .delete(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1, draftLayout: LAYOUT_V1 })
      .expect(409);
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${owner.workspaceId}/workflows/${wfRes.body.id}/publish`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', owner.cookie)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({ expectedDraftRevision: 1 })
      .expect(409);

    await new Promise((r) => setTimeout(r, 100));
    expect(sseService.getActiveStreamCounts().global).toBe(0);
  });

  it('paginates and searches workspaces containing more than 50 workflows cleanly', async () => {
    const owner = await registerUser('p5-many-wf');
    const now = Date.now();
    await prisma.workflow.createMany({
      data: Array.from({ length: 55 }, (_v, idx) => ({
        workspaceId: owner.workspaceId,
        name:
          idx === 54 ? 'OverflowTarget55' : `Batch Workflow ${String(idx + 1).padStart(2, '0')}`,
        draftDefinition: DEF_V1,
        draftRevision: 1,
        createdByUserId: owner.userId,
        updatedAt: new Date(now + idx * 1000),
      })),
    });

    const page1 = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${owner.workspaceId}/workflows?limit=50&includeArchived=true`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(page1.body.workflows).toHaveLength(50);
    expect(page1.body.pagination.hasMore).toBe(true);
    expect(page1.body.pagination.nextCursor).toBeTruthy();

    const page2 = await request(app.getHttpServer())
      .get(
        `/api/v1/workspaces/${owner.workspaceId}/workflows?limit=50&includeArchived=true&cursor=${page1.body.pagination.nextCursor}`,
      )
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(page2.body.workflows).toHaveLength(5);
    expect(page2.body.pagination.hasMore).toBe(false);

    const searchRes = await request(app.getHttpServer())
      .get(
        `/api/v1/workspaces/${owner.workspaceId}/workflows?limit=50&includeArchived=true&search=OverflowTarget55`,
      )
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(searchRes.body.workflows).toHaveLength(1);
    expect(searchRes.body.workflows[0].name).toBe('OverflowTarget55');
  });
});
