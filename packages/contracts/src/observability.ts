import { z } from 'zod';
import { AgentEvalReportSchema } from './agent';
import { TriggerKindSchema } from './runs';
import { WorkflowRunStatusSchema } from './enums';
import { UuidSchema } from './identifiers';

export const OBSERVABILITY_WINDOWS = ['1h', '24h', '7d', '30d'] as const;
export const ObservabilityWindowSchema = z.enum(OBSERVABILITY_WINDOWS);
export type ObservabilityWindow = z.infer<typeof ObservabilityWindowSchema>;

export const ObservabilitySummaryQuerySchema = z.object({
  window: ObservabilityWindowSchema.default('24h'),
});
export type ObservabilitySummaryQuery = z.infer<typeof ObservabilitySummaryQuerySchema>;

export const ObservabilityEvaluationQuerySchema = z.object({
  dataset: z.enum(['v2.0.0', 'v1.0.0']).default('v2.0.0'),
});
export type ObservabilityEvaluationQuery = z.infer<typeof ObservabilityEvaluationQuerySchema>;

export const ThroughputBucketSchema = z.object({
  bucketStart: z.string().datetime(),
  total: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  needsReview: z.number().int().nonnegative(),
});

export const FailureClassCountSchema = z.object({
  errorClass: z.string(),
  count: z.number().int().nonnegative(),
});

export const ProviderUsageBreakdownSchema = z.object({
  provider: z.string(),
  isMock: z.boolean(),
  requests: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  unknownSettlements: z.number().int().nonnegative(),
});

export const ObservabilityRecentRunSchema = z.object({
  id: UuidSchema,
  workflowId: UuidSchema,
  workflowName: z.string(),
  status: WorkflowRunStatusSchema,
  triggerType: TriggerKindSchema,
  durationMs: z.number().int().nonnegative().nullable(),
  traceId: z.string().nullable(),
  createdAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable(),
});

export const WorkspaceObservabilitySummarySchema = z.object({
  workspaceId: UuidSchema,
  window: ObservabilityWindowSchema,
  windowStart: z.string().datetime(),
  windowEnd: z.string().datetime(),
  generatedAt: z.string().datetime(),
  executions: z.object({
    total: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    waitingApproval: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    needsReview: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    cancelRequested: z.number().int().nonnegative(),
    /**
     * Explicit success rate denominator: SUCCEEDED / (SUCCEEDED + FAILED + CANCELLED + NEEDS_REVIEW).
     * Null when zero completed runs exist in the selected window (never fabricated as 0% or 100%).
     */
    successRate: z.number().nullable(),
    successRateDenominator: z.literal('completed_runs_excluding_active_and_waiting'),
  }),
  durations: z.object({
    sampleCount: z.number().int().nonnegative(),
    meanMs: z.number().nullable(),
    p50Ms: z.number().nullable(),
    p95Ms: z.number().nullable(),
    maxMs: z.number().nullable(),
  }),
  retries: z.object({
    totalRetries: z.number().int().nonnegative(),
    failureByErrorClass: z.array(FailureClassCountSchema),
  }),
  throughputSeries: z.array(ThroughputBucketSchema),
  aiUsage: z.object({
    mockRequests: z.number().int().nonnegative(),
    mockTokens: z.number().int().nonnegative(),
    liveRequests: z.number().int().nonnegative(),
    liveTokens: z.number().int().nonnegative(),
    unknownSettlements: z.number().int().nonnegative(),
    byProvider: z.array(ProviderUsageBreakdownSchema),
    hourlyQuota: z.object({
      usedRequests: z.number().int().nonnegative(),
      maxRequests: z.number().int().positive(),
      usedTokens: z.number().int().nonnegative(),
      reservedTokens: z.number().int().nonnegative(),
      maxTokens: z.number().int().positive(),
    }),
  }),
  governance: z.object({
    pendingApprovals: z.number().int().nonnegative(),
    unresolvedEffects: z.number().int().nonnegative(),
    effectsByStatus: z.record(z.string(), z.number().int().nonnegative()),
  }),
  recentRuns: z.array(ObservabilityRecentRunSchema),
  telemetry: z.object({
    otelEnabled: z.boolean(),
    metricsProtected: z.boolean(),
  }),
});

export type WorkspaceObservabilitySummary = z.infer<typeof WorkspaceObservabilitySummarySchema>;

export const ObservabilityEvaluationResponseSchema = z.object({
  availableDatasets: z.array(z.enum(['v2.0.0', 'v1.0.0'])),
  report: AgentEvalReportSchema,
  comparisonNote: z.string(),
});

export type ObservabilityEvaluationResponse = z.infer<typeof ObservabilityEvaluationResponseSchema>;
