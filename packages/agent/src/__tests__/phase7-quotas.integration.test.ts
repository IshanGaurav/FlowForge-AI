import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { loadWorkspaceEnv } from '@flowforge/test-utils';
import { AtomicQuotaManager, QuotaExceededError } from '../quota/atomic-quota-manager';

describe('Phase 7 Atomic PostgreSQL Quota Concurrency & Conservative Settlement (integration)', () => {
  let prisma: PrismaClient;
  const workspaceIds: string[] = [];

  async function createTestWorkspace(prefix: string): Promise<string> {
    const ws = await prisma.workspace.create({
      data: {
        name: `${prefix} WS`,
        slug: `${prefix}-${randomUUID().slice(0, 8)}`,
      },
    });
    workspaceIds.push(ws.id);
    return ws.id;
  }

  beforeAll(() => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL!);
  });

  afterAll(async () => {
    if (workspaceIds.length > 0) {
      await prisma.usageReservation.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.workspaceAiPolicy.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    await prisma.$disconnect();
  });

  it('prevents concurrent oversubscription of workspace request & token caps', async () => {
    const wsId = await createTestWorkspace('p7-quota-ws');
    await prisma.workspaceAiPolicy.create({
      data: {
        workspaceId: wsId,
        maxRequestsPerHour: 3,
        maxTokensPerHour: 3000,
        maxTokensPerRun: 3000,
      },
    });

    const mgr = new AtomicQuotaManager(prisma, {
      maxRequestsPerHour: 1000,
      maxTokensPerHour: 1_000_000,
    });

    const attempts = Array.from({ length: 10 }, (_v, i) =>
      mgr.reserveUsage({
        workspaceId: wsId,
        logicalCallKey: `burst-call-${i}`,
        provider: 'mock',
        model: 'flowforge-mock-triage-v1',
        isMock: true,
        reservedRequests: 1,
        reservedTokens: 500,
      }),
    );

    const results = await Promise.allSettled(attempts);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(3);
    expect(rejected).toHaveLength(7);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(QuotaExceededError);
      expect((r.reason as QuotaExceededError).scope).toBe('workspace');
    }
  });

  it('enforces idempotency, SETTLED actuals, and conservative SETTLED_UNKNOWN retention', async () => {
    const wsId = await createTestWorkspace('p7-quota-settle');
    const mgr = new AtomicQuotaManager(prisma, {
      maxRequestsPerHour: 1000,
      maxTokensPerHour: 1_000_000,
    });

    const r1 = await mgr.reserveUsage({
      workspaceId: wsId,
      logicalCallKey: 'idem-key-1',
      provider: 'mock',
      model: 'flowforge-mock-triage-v1',
      isMock: true,
      reservedTokens: 1000,
    });
    const r1Replay = await mgr.reserveUsage({
      workspaceId: wsId,
      logicalCallKey: 'idem-key-1',
      provider: 'mock',
      model: 'flowforge-mock-triage-v1',
      isMock: true,
      reservedTokens: 1000,
    });
    expect(r1Replay.idempotentReplay).toBe(true);
    expect(r1Replay.id).toBe(r1.id);

    // Settle actual tokens (smaller than reserved)
    await mgr.settleUsage(r1.id, {
      promptTokens: 120,
      completionTokens: 80,
      totalTokens: 200,
      estimated: false,
    });

    // Reserve second call and settle conservatively as UNKNOWN -> reserved tokens remain counted
    const r2 = await mgr.reserveUsage({
      workspaceId: wsId,
      logicalCallKey: 'unknown-key-2',
      provider: 'mock',
      model: 'flowforge-mock-triage-v1',
      isMock: true,
      reservedTokens: 750,
    });
    await mgr.settleUnknownUsage(r2.id, 'simulated_timeout_after_send');

    const snapshot = await mgr.getWorkspaceUsageSnapshot(wsId);
    // 200 actual + 750 conservatively retained = 950 tokens (NOT 200!)
    expect(snapshot.workspace.usedTokens).toBe(950);
    expect(snapshot.workspace.usedRequests).toBe(2);

    // Reconcile abandoned reservation sweep marks stale RESERVED rows as SETTLED_UNKNOWN
    const r3 = await mgr.reserveUsage({
      workspaceId: wsId,
      logicalCallKey: 'abandoned-key-3',
      provider: 'mock',
      model: 'flowforge-mock-triage-v1',
      isMock: true,
      reservedTokens: 400,
    });
    await prisma.usageReservation.update({
      where: { id: r3.id },
      data: { createdAt: new Date(Date.now() - 300_000) },
    });
    const swept = await mgr.reconcileAbandonedReservations(60_000);
    expect(swept).toBeGreaterThanOrEqual(1);
    const reloaded = await prisma.usageReservation.findUniqueOrThrow({ where: { id: r3.id } });
    expect(reloaded.status).toBe('SETTLED_UNKNOWN');
    expect(reloaded.actualTotalTokens).toBeNull();
  });
});
