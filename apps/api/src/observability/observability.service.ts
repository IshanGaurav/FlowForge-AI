import { Inject, Injectable } from '@nestjs/common';
import { runOfflineAgentEvaluation, type EvalDatasetVersion } from '@flowforge/agent';
import type {
  AgentEvalReport,
  ObservabilityEvaluationResponse,
  ObservabilityWindow,
  WorkspaceObservabilitySummary,
} from '@flowforge/contracts';
import { AiService } from '../ai/ai.service';
import { ApiConfigService } from '../config/api-config.service';
import { DatabaseService } from '../infrastructure/database/database.service';

const WINDOW_MS: Readonly<Record<ObservabilityWindow, number>> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

@Injectable()
export class ObservabilityService {
  private readonly evalCache = new Map<EvalDatasetVersion, AgentEvalReport>();

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AiService) private readonly aiService: AiService,
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
  ) {}

  async getSummary(
    workspaceId: string,
    windowKey: ObservabilityWindow,
  ): Promise<WorkspaceObservabilitySummary> {
    const db = this.database.getClient();
    const now = new Date();
    const windowStart = new Date(now.getTime() - WINDOW_MS[windowKey]);
    const bucketUnit = windowKey === '1h' || windowKey === '24h' ? 'hour' : 'day';

    const [
      statusCounts,
      durationRows,
      retryRows,
      failureRows,
      throughputRows,
      aiRows,
      pendingApprovals,
      effectGroups,
      recentRuns,
      hourlyUsage,
    ] = await Promise.all([
      db.workflowRun.groupBy({
        by: ['status'],
        where: { workspaceId, createdAt: { gte: windowStart } },
        _count: { _all: true },
      }),
      db.$queryRaw<
        Array<{
          sample_count: number;
          mean_ms: number | null;
          p50_ms: number | null;
          p95_ms: number | null;
          max_ms: number | null;
        }>
      >`
        SELECT
          COUNT(*)::int AS "sample_count",
          AVG(EXTRACT(EPOCH FROM ("completed_at" - COALESCE("started_at", "created_at"))) * 1000)::float8 AS "mean_ms",
          PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ("completed_at" - COALESCE("started_at", "created_at"))) * 1000)::float8 AS "p50_ms",
          PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ("completed_at" - COALESCE("started_at", "created_at"))) * 1000)::float8 AS "p95_ms",
          MAX(EXTRACT(EPOCH FROM ("completed_at" - COALESCE("started_at", "created_at"))) * 1000)::float8 AS "max_ms"
        FROM "workflow_runs"
        WHERE "workspace_id" = ${workspaceId}::uuid
          AND "created_at" >= ${windowStart}
          AND "completed_at" IS NOT NULL
          AND "status" IN ('SUCCEEDED'::"WorkflowRunStatus", 'FAILED'::"WorkflowRunStatus", 'CANCELLED'::"WorkflowRunStatus", 'NEEDS_REVIEW'::"WorkflowRunStatus")
      `,
      db.$queryRaw<Array<{ total_retries: number }>>`
        SELECT COUNT(*)::int AS "total_retries"
        FROM "node_attempts"
        WHERE "workspace_id" = ${workspaceId}::uuid
          AND "started_at" >= ${windowStart}
          AND "attempt_no" > 1
      `,
      db.$queryRaw<Array<{ error_class: string; cnt: number }>>`
        SELECT "error_class"::text AS "error_class", COUNT(*)::int AS "cnt"
        FROM "node_attempts"
        WHERE "workspace_id" = ${workspaceId}::uuid
          AND "started_at" >= ${windowStart}
          AND "error_class" IS NOT NULL
        GROUP BY "error_class"
        ORDER BY "cnt" DESC
        LIMIT 10
      `,
      bucketUnit === 'hour'
        ? db.$queryRaw<
            Array<{
              bucket_start: Date;
              total: number;
              succeeded: number;
              failed: number;
              cancelled: number;
              needs_review: number;
            }>
          >`
            SELECT
              DATE_TRUNC('hour', "created_at") AS "bucket_start",
              COUNT(*)::int AS "total",
              COUNT(*) FILTER (WHERE "status" = 'SUCCEEDED'::"WorkflowRunStatus")::int AS "succeeded",
              COUNT(*) FILTER (WHERE "status" = 'FAILED'::"WorkflowRunStatus")::int AS "failed",
              COUNT(*) FILTER (WHERE "status" = 'CANCELLED'::"WorkflowRunStatus")::int AS "cancelled",
              COUNT(*) FILTER (WHERE "status" = 'NEEDS_REVIEW'::"WorkflowRunStatus")::int AS "needs_review"
            FROM "workflow_runs"
            WHERE "workspace_id" = ${workspaceId}::uuid
              AND "created_at" >= ${windowStart}
            GROUP BY 1
            ORDER BY 1 ASC
            LIMIT 48
          `
        : db.$queryRaw<
            Array<{
              bucket_start: Date;
              total: number;
              succeeded: number;
              failed: number;
              cancelled: number;
              needs_review: number;
            }>
          >`
            SELECT
              DATE_TRUNC('day', "created_at") AS "bucket_start",
              COUNT(*)::int AS "total",
              COUNT(*) FILTER (WHERE "status" = 'SUCCEEDED'::"WorkflowRunStatus")::int AS "succeeded",
              COUNT(*) FILTER (WHERE "status" = 'FAILED'::"WorkflowRunStatus")::int AS "failed",
              COUNT(*) FILTER (WHERE "status" = 'CANCELLED'::"WorkflowRunStatus")::int AS "cancelled",
              COUNT(*) FILTER (WHERE "status" = 'NEEDS_REVIEW'::"WorkflowRunStatus")::int AS "needs_review"
            FROM "workflow_runs"
            WHERE "workspace_id" = ${workspaceId}::uuid
              AND "created_at" >= ${windowStart}
            GROUP BY 1
            ORDER BY 1 ASC
            LIMIT 40
          `,
      db.$queryRaw<
        Array<{
          provider: string;
          is_mock: boolean;
          requests: number;
          tokens: number;
          unknown_settlements: number;
        }>
      >`
        SELECT
          "provider",
          "is_mock",
          COUNT(*)::int AS "requests",
          COALESCE(SUM(COALESCE("actual_total_tokens", "reserved_tokens")), 0)::int AS "tokens",
          COUNT(*) FILTER (WHERE "status" = 'SETTLED_UNKNOWN'::"UsageReservationStatus")::int AS "unknown_settlements"
        FROM "usage_reservations"
        WHERE "workspace_id" = ${workspaceId}::uuid
          AND "created_at" >= ${windowStart}
          AND "status" <> 'RELEASED'::"UsageReservationStatus"
        GROUP BY "provider", "is_mock"
        ORDER BY "tokens" DESC
      `,
      db.approval.count({
        where: { workspaceId, status: 'PENDING' },
      }),
      db.effect.groupBy({
        by: ['status'],
        where: { workspaceId },
        _count: { _all: true },
      }),
      db.workflowRun.findMany({
        where: { workspaceId, createdAt: { gte: windowStart } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 20,
        include: { workflow: { select: { name: true } } },
      }),
      this.aiService.getUsage(workspaceId),
    ]);

    const byStatus: Record<string, number> = {};
    for (const row of statusCounts) {
      byStatus[row.status] = row._count._all;
    }

    const succeeded = byStatus.SUCCEEDED ?? 0;
    const failed = byStatus.FAILED ?? 0;
    const cancelled = byStatus.CANCELLED ?? 0;
    const needsReview = byStatus.NEEDS_REVIEW ?? 0;
    const queued = byStatus.QUEUED ?? 0;
    const running = byStatus.RUNNING ?? 0;
    const cancelRequested = byStatus.CANCEL_REQUESTED ?? 0;
    const waitingApproval = byStatus.WAITING_APPROVAL ?? 0;
    const completed = succeeded + failed + cancelled + needsReview;
    const active = queued + running + cancelRequested;
    const total = completed + active + waitingApproval;

    const dur = durationRows[0];
    const round1 = (v: number | null | undefined): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null;

    let mockRequests = 0;
    let mockTokens = 0;
    let liveRequests = 0;
    let liveTokens = 0;
    let unknownSettlements = 0;
    for (const row of aiRows) {
      unknownSettlements += row.unknown_settlements;
      if (row.is_mock) {
        mockRequests += row.requests;
        mockTokens += row.tokens;
      } else {
        liveRequests += row.requests;
        liveTokens += row.tokens;
      }
    }

    const effectsByStatus: Record<string, number> = {};
    let unresolvedEffects = 0;
    for (const row of effectGroups) {
      effectsByStatus[row.status] = row._count._all;
      if (row.status === 'IN_FLIGHT' || row.status === 'NEEDS_REVIEW') {
        unresolvedEffects += row._count._all;
      }
    }

    return {
      workspaceId,
      window: windowKey,
      windowStart: windowStart.toISOString(),
      windowEnd: now.toISOString(),
      generatedAt: now.toISOString(),
      executions: {
        total,
        completed,
        active,
        waitingApproval,
        succeeded,
        failed,
        cancelled,
        needsReview,
        queued,
        running,
        cancelRequested,
        successRate: completed > 0 ? Number((succeeded / completed).toFixed(4)) : null,
        successRateDenominator: 'completed_runs_excluding_active_and_waiting',
      },
      durations: {
        sampleCount: dur?.sample_count ?? 0,
        meanMs: round1(dur?.mean_ms),
        p50Ms: round1(dur?.p50_ms),
        p95Ms: round1(dur?.p95_ms),
        maxMs: round1(dur?.max_ms),
      },
      retries: {
        totalRetries: retryRows[0]?.total_retries ?? 0,
        failureByErrorClass: failureRows.map((r) => ({
          errorClass: r.error_class,
          count: r.cnt,
        })),
      },
      throughputSeries: throughputRows.map((r) => ({
        bucketStart: r.bucket_start.toISOString(),
        total: r.total,
        succeeded: r.succeeded,
        failed: r.failed,
        cancelled: r.cancelled,
        needsReview: r.needs_review,
      })),
      aiUsage: {
        mockRequests,
        mockTokens,
        liveRequests,
        liveTokens,
        unknownSettlements,
        byProvider: aiRows.map((r) => ({
          provider: r.provider,
          isMock: r.is_mock,
          requests: r.requests,
          tokens: r.tokens,
          unknownSettlements: r.unknown_settlements,
        })),
        hourlyQuota: {
          usedRequests: hourlyUsage.workspace.usedRequests,
          maxRequests: hourlyUsage.workspace.maxRequests,
          usedTokens: hourlyUsage.workspace.usedTokens,
          reservedTokens: hourlyUsage.workspace.reservedTokens,
          maxTokens: hourlyUsage.workspace.maxTokens,
        },
      },
      governance: {
        pendingApprovals,
        unresolvedEffects,
        effectsByStatus,
      },
      recentRuns: recentRuns.map((run) => ({
        id: run.id,
        workflowId: run.workflowId,
        workflowName: run.workflow.name,
        status: run.status,
        triggerType: run.triggerType,
        durationMs:
          run.completedAt && (run.startedAt ?? run.createdAt)
            ? Math.max(0, run.completedAt.getTime() - (run.startedAt ?? run.createdAt).getTime())
            : null,
        traceId: run.traceId ?? null,
        createdAt: run.createdAt.toISOString(),
        completedAt: run.completedAt ? run.completedAt.toISOString() : null,
      })),
      telemetry: {
        otelEnabled: this.config.otelEnabled,
        metricsProtected: this.config.metricsScrapeToken.length > 0,
      },
    };
  }

  async getEvaluationReport(
    datasetVersion: EvalDatasetVersion,
  ): Promise<ObservabilityEvaluationResponse> {
    let report = this.evalCache.get(datasetVersion);
    if (!report) {
      report = await runOfflineAgentEvaluation({ datasetVersion });
      this.evalCache.set(datasetVersion, report);
    }
    return {
      availableDatasets: ['v2.0.0', 'v1.0.0'],
      report,
      comparisonNote:
        'Scores across dataset v1.0.0 (30 cases, Phase 7 baseline) and v2.0.0 (126 cases, Phase 9 expansion) are NOT directly comparable due to different class distributions, ambiguity, and adversarial coverage. Deterministic mock results NEVER establish real Gemini, Groq, or Ollama model quality.',
    };
  }
}
