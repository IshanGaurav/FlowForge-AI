import {
  DEFAULT_ALLOWED_MODELS,
  MCP_TOOL_NAMES,
  type AiProviderName,
  type WorkspaceAiUsageSummary,
} from '@flowforge/contracts';
import {
  getDbNow,
  lockGlobalAiQuota,
  lockWorkspaceAiQuota,
  type PrismaClient,
} from '@flowforge/database';
import type { ModelUsage } from '../types';

export interface GlobalQuotaLimits {
  readonly maxRequestsPerHour: number;
  readonly maxTokensPerHour: number;
}

export interface EffectiveWorkspaceQuotaLimits {
  readonly maxRequestsPerHour: number;
  readonly maxTokensPerHour: number;
  readonly maxTokensPerRun: number;
}

export const DEFAULT_GLOBAL_QUOTA_LIMITS: GlobalQuotaLimits = {
  maxRequestsPerHour: 200,
  maxTokensPerHour: 200_000,
};

export const DEFAULT_WORKSPACE_QUOTA_LIMITS: EffectiveWorkspaceQuotaLimits = {
  maxRequestsPerHour: 60,
  maxTokensPerHour: 60_000,
  maxTokensPerRun: 12_000,
};

export class QuotaExceededError extends Error {
  readonly scope: 'global' | 'workspace' | 'run';
  readonly metric: 'requests' | 'tokens';
  readonly limit: number;
  readonly currentUsed: number;
  readonly requested: number;
  readonly windowResetAt: string;

  constructor(params: {
    scope: 'global' | 'workspace' | 'run';
    metric: 'requests' | 'tokens';
    limit: number;
    currentUsed: number;
    requested: number;
    windowResetAt: string;
  }) {
    super(
      `AI ${params.scope} ${params.metric} quota exceeded (used=${params.currentUsed}, requested=${params.requested}, limit=${params.limit}, resetsAt=${params.windowResetAt}).`,
    );
    this.name = 'QuotaExceededError';
    this.scope = params.scope;
    this.metric = params.metric;
    this.limit = params.limit;
    this.currentUsed = params.currentUsed;
    this.requested = params.requested;
    this.windowResetAt = params.windowResetAt;
  }
}

export interface ReserveUsageParams {
  readonly workspaceId: string;
  readonly runId?: string | null;
  readonly nodeRunId?: string | null;
  readonly logicalCallKey: string;
  readonly provider: AiProviderName;
  readonly model: string;
  readonly isMock: boolean;
  readonly reservedRequests?: number;
  readonly reservedTokens: number;
  readonly workspaceLimits?: EffectiveWorkspaceQuotaLimits;
  readonly globalLimits?: GlobalQuotaLimits;
  readonly nowOverride?: Date;
}

export interface ReservationRecord {
  readonly id: string;
  readonly logicalCallKey: string;
  readonly status: 'RESERVED' | 'SETTLED' | 'SETTLED_UNKNOWN' | 'RELEASED';
  readonly reservedRequests: number;
  readonly reservedTokens: number;
  readonly windowStart: Date;
  readonly idempotentReplay: boolean;
}

function getHourWindowBounds(now: Date): { windowStart: Date; windowEnd: Date } {
  const windowStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 0, 0, 0),
  );
  const windowEnd = new Date(windowStart.getTime() + 60 * 60 * 1000);
  return { windowStart, windowEnd };
}

/**
 * Resolves workspace AI policy from DB, returning safe zero-cost defaults when no row exists yet.
 */
export async function loadEffectiveWorkspaceAiPolicy(
  prisma: PrismaClient,
  workspaceId: string,
  defaults?: {
    maxRequestsPerHour?: number;
    maxTokensPerHour?: number;
  },
) {
  const row = await prisma.workspaceAiPolicy.findUnique({ where: { workspaceId } });
  if (row) {
    return {
      workspaceId: row.workspaceId,
      enabledProviders: row.enabledProviders as AiProviderName[],
      allowedModels:
        row.allowedModels &&
        typeof row.allowedModels === 'object' &&
        !Array.isArray(row.allowedModels)
          ? (row.allowedModels as Record<string, string[]>)
          : { ...DEFAULT_ALLOWED_MODELS },
      allowedMcpTools: row.allowedMcpTools,
      maxRequestsPerHour: row.maxRequestsPerHour,
      maxTokensPerHour: row.maxTokensPerHour,
      maxTokensPerRun: row.maxTokensPerRun,
      maxStepsPerAgent: row.maxStepsPerAgent,
      maxToolCallsPerAgent: row.maxToolCallsPerAgent,
      allowHostedProviders: row.allowHostedProviders,
      allowLocalOllama: row.allowLocalOllama,
      updatedByUserId: row.updatedByUserId,
      updatedAt: row.updatedAt,
    };
  }

  return {
    workspaceId,
    enabledProviders: ['mock'] as AiProviderName[],
    allowedModels: {
      mock: [...DEFAULT_ALLOWED_MODELS.mock],
      gemini: [...DEFAULT_ALLOWED_MODELS.gemini],
      groq: [...DEFAULT_ALLOWED_MODELS.groq],
      ollama: [...DEFAULT_ALLOWED_MODELS.ollama],
    },
    allowedMcpTools: [...MCP_TOOL_NAMES],
    maxRequestsPerHour:
      defaults?.maxRequestsPerHour ?? DEFAULT_WORKSPACE_QUOTA_LIMITS.maxRequestsPerHour,
    maxTokensPerHour: defaults?.maxTokensPerHour ?? DEFAULT_WORKSPACE_QUOTA_LIMITS.maxTokensPerHour,
    maxTokensPerRun: DEFAULT_WORKSPACE_QUOTA_LIMITS.maxTokensPerRun,
    maxStepsPerAgent: 6,
    maxToolCallsPerAgent: 6,
    allowHostedProviders: false,
    allowLocalOllama: false,
    updatedByUserId: null,
    updatedAt: new Date(0),
  };
}

/**
 * Atomic PostgreSQL-backed quota reservation manager.
 *
 * Concurrency & Reliability Invariants:
 * 1. Always acquires advisory locks in strict canonical order: GLOBAL -> WORKSPACE.
 * 2. Reserves request count and conservative token estimate BEFORE every provider call,
 *    retry, or explicit fallback.
 * 3. Counts `RESERVED`, `SETTLED`, and `SETTLED_UNKNOWN` rows against caps.
 * 4. If provider usage is unknown (crash/timeout/disconnect after send), settles as
 *    `SETTLED_UNKNOWN` retaining `reservedTokens` conservatively — NEVER resets to 0.
 * 5. `RELEASED` is used strictly for calls provably aborted before transmission.
 */
export class AtomicQuotaManager {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly defaultGlobalLimits: GlobalQuotaLimits = DEFAULT_GLOBAL_QUOTA_LIMITS,
  ) {}

  async reserveUsage(params: ReserveUsageParams): Promise<ReservationRecord> {
    const reservedRequests = params.reservedRequests ?? 1;
    const reservedTokens = Math.max(0, Math.floor(params.reservedTokens));
    const globalLimits = params.globalLimits ?? this.defaultGlobalLimits;

    return this.prisma.$transaction(async (tx) => {
      // Canonical lock order: GLOBAL -> WORKSPACE (deadlock-free)
      await lockGlobalAiQuota(tx);
      await lockWorkspaceAiQuota(tx, params.workspaceId);

      // Idempotent lookup by (workspaceId, logicalCallKey)
      const existing = await tx.usageReservation.findUnique({
        where: {
          workspaceId_logicalCallKey: {
            workspaceId: params.workspaceId,
            logicalCallKey: params.logicalCallKey,
          },
        },
      });
      if (existing) {
        return {
          id: existing.id,
          logicalCallKey: existing.logicalCallKey,
          status: existing.status,
          reservedRequests: existing.reservedRequests,
          reservedTokens: existing.reservedTokens,
          windowStart: existing.windowStart,
          idempotentReplay: true,
        };
      }

      const dbNow = params.nowOverride ?? (await getDbNow(tx));
      const { windowStart, windowEnd } = getHourWindowBounds(dbNow);
      const windowResetAt = windowEnd.toISOString();

      let wsLimits = params.workspaceLimits;
      if (!wsLimits) {
        const policy = await tx.workspaceAiPolicy.findUnique({
          where: { workspaceId: params.workspaceId },
          select: { maxRequestsPerHour: true, maxTokensPerHour: true, maxTokensPerRun: true },
        });
        wsLimits = policy ?? DEFAULT_WORKSPACE_QUOTA_LIMITS;
      }

      // Global hourly window usage (active statuses: RESERVED, SETTLED, SETTLED_UNKNOWN)
      const globalAgg = await tx.$queryRaw<Array<{ reqs: number; tokens: number }>>`
        SELECT
          COALESCE(SUM("reserved_requests"), 0)::int AS "reqs",
          COALESCE(SUM(COALESCE("actual_total_tokens", "reserved_tokens")), 0)::int AS "tokens"
        FROM "usage_reservations"
        WHERE "window_start" = ${windowStart}
          AND "status" IN ('RESERVED'::"UsageReservationStatus", 'SETTLED'::"UsageReservationStatus", 'SETTLED_UNKNOWN'::"UsageReservationStatus")
      `;
      const globalReqs = globalAgg[0]?.reqs ?? 0;
      const globalTokens = globalAgg[0]?.tokens ?? 0;

      if (globalReqs + reservedRequests > globalLimits.maxRequestsPerHour) {
        throw new QuotaExceededError({
          scope: 'global',
          metric: 'requests',
          limit: globalLimits.maxRequestsPerHour,
          currentUsed: globalReqs,
          requested: reservedRequests,
          windowResetAt,
        });
      }
      if (globalTokens + reservedTokens > globalLimits.maxTokensPerHour) {
        throw new QuotaExceededError({
          scope: 'global',
          metric: 'tokens',
          limit: globalLimits.maxTokensPerHour,
          currentUsed: globalTokens,
          requested: reservedTokens,
          windowResetAt,
        });
      }

      // Workspace hourly window usage
      const wsAgg = await tx.$queryRaw<Array<{ reqs: number; tokens: number }>>`
        SELECT
          COALESCE(SUM("reserved_requests"), 0)::int AS "reqs",
          COALESCE(SUM(COALESCE("actual_total_tokens", "reserved_tokens")), 0)::int AS "tokens"
        FROM "usage_reservations"
        WHERE "workspace_id" = ${params.workspaceId}::uuid
          AND "window_start" = ${windowStart}
          AND "status" IN ('RESERVED'::"UsageReservationStatus", 'SETTLED'::"UsageReservationStatus", 'SETTLED_UNKNOWN'::"UsageReservationStatus")
      `;
      const wsReqs = wsAgg[0]?.reqs ?? 0;
      const wsTokens = wsAgg[0]?.tokens ?? 0;

      if (wsReqs + reservedRequests > wsLimits.maxRequestsPerHour) {
        throw new QuotaExceededError({
          scope: 'workspace',
          metric: 'requests',
          limit: wsLimits.maxRequestsPerHour,
          currentUsed: wsReqs,
          requested: reservedRequests,
          windowResetAt,
        });
      }
      if (wsTokens + reservedTokens > wsLimits.maxTokensPerHour) {
        throw new QuotaExceededError({
          scope: 'workspace',
          metric: 'tokens',
          limit: wsLimits.maxTokensPerHour,
          currentUsed: wsTokens,
          requested: reservedTokens,
          windowResetAt,
        });
      }

      // Per-run token cap (if attached to a workflow run)
      if (params.runId) {
        const runAgg = await tx.$queryRaw<Array<{ tokens: number }>>`
          SELECT
            COALESCE(SUM(COALESCE("actual_total_tokens", "reserved_tokens")), 0)::int AS "tokens"
          FROM "usage_reservations"
          WHERE "workspace_id" = ${params.workspaceId}::uuid
            AND "run_id" = ${params.runId}::uuid
            AND "status" IN ('RESERVED'::"UsageReservationStatus", 'SETTLED'::"UsageReservationStatus", 'SETTLED_UNKNOWN'::"UsageReservationStatus")
        `;
        const runTokens = runAgg[0]?.tokens ?? 0;
        if (runTokens + reservedTokens > wsLimits.maxTokensPerRun) {
          throw new QuotaExceededError({
            scope: 'run',
            metric: 'tokens',
            limit: wsLimits.maxTokensPerRun,
            currentUsed: runTokens,
            requested: reservedTokens,
            windowResetAt,
          });
        }
      }

      const created = await tx.usageReservation.create({
        data: {
          workspaceId: params.workspaceId,
          runId: params.runId ?? null,
          nodeRunId: params.nodeRunId ?? null,
          logicalCallKey: params.logicalCallKey,
          provider: params.provider,
          model: params.model,
          isMock: params.isMock,
          windowStart,
          reservedRequests,
          reservedTokens,
          status: 'RESERVED',
        },
      });

      return {
        id: created.id,
        logicalCallKey: created.logicalCallKey,
        status: created.status,
        reservedRequests: created.reservedRequests,
        reservedTokens: created.reservedTokens,
        windowStart: created.windowStart,
        idempotentReplay: false,
      };
    });
  }

  async settleUsage(reservationId: string, usage: ModelUsage): Promise<void> {
    const invalidUsage =
      !Number.isFinite(usage.promptTokens) ||
      !Number.isFinite(usage.completionTokens) ||
      !Number.isFinite(usage.totalTokens) ||
      usage.promptTokens < 0 ||
      usage.completionTokens < 0 ||
      usage.totalTokens < 0 ||
      (usage.estimated && usage.totalTokens <= 0);

    if (invalidUsage) {
      // Missing/invalid usage metadata: conservatively retain reserved_tokens instead of reporting 0.
      await this.prisma.usageReservation.updateMany({
        where: {
          id: reservationId,
          status: { in: ['RESERVED', 'SETTLED_UNKNOWN'] },
        },
        data: {
          status: 'SETTLED_UNKNOWN',
          actualPromptTokens: null,
          actualCompletionTokens: null,
          actualTotalTokens: null,
          settledAt: new Date(),
          reason: 'provider_usage_missing_or_invalid_retained_reserved',
        },
      });
      return;
    }

    const promptTokens = Math.floor(usage.promptTokens);
    const completionTokens = Math.floor(usage.completionTokens);
    // Record the exact actual total (never clamp to reservedTokens so overshoot is visible and enforced).
    const totalTokens = Math.max(promptTokens + completionTokens, Math.floor(usage.totalTokens));

    await this.prisma.usageReservation.updateMany({
      where: {
        id: reservationId,
        status: { in: ['RESERVED', 'SETTLED_UNKNOWN'] },
      },
      data: {
        status: 'SETTLED',
        actualPromptTokens: promptTokens,
        actualCompletionTokens: completionTokens,
        actualTotalTokens: totalTokens,
        settledAt: new Date(),
        reason: usage.estimated ? 'settled_estimated_usage' : 'settled_actual_usage',
      },
    });
  }

  async settleUnknownUsage(reservationId: string, reason: string): Promise<void> {
    await this.prisma.usageReservation.updateMany({
      where: { id: reservationId, status: 'RESERVED' },
      data: {
        status: 'SETTLED_UNKNOWN',
        settledAt: new Date(),
        reason: reason.slice(0, 250),
      },
    });
  }

  async releasePreSendReservation(reservationId: string, reason: string): Promise<void> {
    await this.prisma.usageReservation.updateMany({
      where: { id: reservationId, status: 'RESERVED' },
      data: {
        status: 'RELEASED',
        actualPromptTokens: 0,
        actualCompletionTokens: 0,
        actualTotalTokens: 0,
        settledAt: new Date(),
        reason: reason.slice(0, 250),
      },
    });
  }

  /**
   * Conservative scheduler sweep: transitions abandoned `RESERVED` entries (older than
   * `staleAfterMs` or whose attached `nodeRun` is no longer actively leased) into
   * `SETTLED_UNKNOWN`, preserving their reserved tokens against hourly caps.
   */
  async reconcileAbandonedReservations(staleAfterMs = 120_000): Promise<number> {
    const staleBefore = new Date(Date.now() - staleAfterMs);
    const candidates = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT ur."id"
      FROM "usage_reservations" ur
      LEFT JOIN "node_runs" nr ON nr."id" = ur."node_run_id"
      WHERE ur."status" = 'RESERVED'::"UsageReservationStatus"
        AND (
          ur."created_at" < ${staleBefore}
          OR (
            ur."node_run_id" IS NOT NULL
            AND (
              nr."id" IS NULL
              OR nr."status" <> 'RUNNING'::"NodeRunStatus"
              OR nr."lease_until" IS NULL
              OR nr."lease_until" <= NOW()
            )
          )
        )
      LIMIT 100
    `;

    if (candidates.length === 0) {
      return 0;
    }

    const updated = await this.prisma.usageReservation.updateMany({
      where: {
        id: { in: candidates.map((c) => c.id) },
        status: 'RESERVED',
      },
      data: {
        status: 'SETTLED_UNKNOWN',
        settledAt: new Date(),
        reason: 'reconciled_abandoned_reservation_conservatively',
      },
    });

    return updated.count;
  }

  async getWorkspaceUsageSnapshot(
    workspaceId: string,
    globalLimits?: GlobalQuotaLimits,
  ): Promise<WorkspaceAiUsageSummary> {
    const limits = globalLimits ?? this.defaultGlobalLimits;
    const now = new Date();
    const { windowStart, windowEnd } = getHourWindowBounds(now);
    const policy = await loadEffectiveWorkspaceAiPolicy(this.prisma, workspaceId);

    const [wsRows, globalRows, recent] = await Promise.all([
      this.prisma.$queryRaw<Array<{ reqs: number; tokens: number; reserved_tokens: number }>>`
        SELECT
          COALESCE(SUM("reserved_requests"), 0)::int AS "reqs",
          COALESCE(SUM(COALESCE("actual_total_tokens", "reserved_tokens")), 0)::int AS "tokens",
          COALESCE(SUM(CASE WHEN "status" = 'RESERVED'::"UsageReservationStatus" THEN "reserved_tokens" ELSE 0 END), 0)::int AS "reserved_tokens"
        FROM "usage_reservations"
        WHERE "workspace_id" = ${workspaceId}::uuid
          AND "window_start" = ${windowStart}
          AND "status" IN ('RESERVED'::"UsageReservationStatus", 'SETTLED'::"UsageReservationStatus", 'SETTLED_UNKNOWN'::"UsageReservationStatus")
      `,
      this.prisma.$queryRaw<Array<{ reqs: number; tokens: number }>>`
        SELECT
          COALESCE(SUM("reserved_requests"), 0)::int AS "reqs",
          COALESCE(SUM(COALESCE("actual_total_tokens", "reserved_tokens")), 0)::int AS "tokens"
        FROM "usage_reservations"
        WHERE "window_start" = ${windowStart}
          AND "status" IN ('RESERVED'::"UsageReservationStatus", 'SETTLED'::"UsageReservationStatus", 'SETTLED_UNKNOWN'::"UsageReservationStatus")
      `,
      this.prisma.usageReservation.findMany({
        where: { workspaceId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
    ]);

    const wsReqs = wsRows[0]?.reqs ?? 0;
    const wsTokens = wsRows[0]?.tokens ?? 0;
    const wsReservedTokens = wsRows[0]?.reserved_tokens ?? 0;
    const glReqs = globalRows[0]?.reqs ?? 0;
    const glTokens = globalRows[0]?.tokens ?? 0;

    return {
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      workspace: {
        usedRequests: wsReqs,
        maxRequests: policy.maxRequestsPerHour,
        remainingRequests: Math.max(0, policy.maxRequestsPerHour - wsReqs),
        usedTokens: wsTokens,
        reservedTokens: wsReservedTokens,
        maxTokens: policy.maxTokensPerHour,
        remainingTokens: Math.max(0, policy.maxTokensPerHour - wsTokens),
      },
      global: {
        usedRequests: glReqs,
        maxRequests: limits.maxRequestsPerHour,
        remainingRequests: Math.max(0, limits.maxRequestsPerHour - glReqs),
        usedTokens: glTokens,
        maxTokens: limits.maxTokensPerHour,
        remainingTokens: Math.max(0, limits.maxTokensPerHour - glTokens),
      },
      recentReservations: recent.map((r) => ({
        id: r.id,
        runId: r.runId,
        nodeRunId: r.nodeRunId,
        logicalCallKey: r.logicalCallKey,
        provider: r.provider,
        model: r.model,
        isMock: r.isMock,
        windowStart: r.windowStart.toISOString(),
        reservedRequests: r.reservedRequests,
        reservedTokens: r.reservedTokens,
        actualPromptTokens: r.actualPromptTokens,
        actualCompletionTokens: r.actualCompletionTokens,
        actualTotalTokens: r.actualTotalTokens,
        status: r.status,
        reason: r.reason,
        createdAt: r.createdAt.toISOString(),
        settledAt: r.settledAt ? r.settledAt.toISOString() : null,
      })),
    };
  }
}
