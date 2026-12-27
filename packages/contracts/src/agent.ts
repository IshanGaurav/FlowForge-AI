import { z } from 'zod';
import { UuidSchema } from './identifiers';

export const AI_PROVIDER_NAMES = ['gemini', 'groq', 'ollama', 'mock'] as const;
export const AiProviderNameSchema = z.enum(AI_PROVIDER_NAMES);
export type AiProviderName = z.infer<typeof AiProviderNameSchema>;

export const MCP_OPS_SERVER_ID = 'flowforge-ops' as const;
export const MCP_TOOL_NAMES = [
  'search_issues',
  'get_issue',
  'list_pull_requests',
  'get_check_status',
] as const;
export const McpToolNameSchema = z.enum(MCP_TOOL_NAMES);
export type McpToolName = z.infer<typeof McpToolNameSchema>;

export const AGENT_OUTPUT_SCHEMA_IDS = ['issue_triage', 'engineering_report', 'generic'] as const;
export const AgentOutputSchemaIdSchema = z.enum(AGENT_OUTPUT_SCHEMA_IDS);
export type AgentOutputSchemaId = z.infer<typeof AgentOutputSchemaIdSchema>;

export const AgentStepKindSchema = z.enum(['MODEL_CALL', 'TOOL_CALL', 'FINAL_OUTPUT', 'RECOVERY']);
export type AgentStepKind = z.infer<typeof AgentStepKindSchema>;

export const AgentStepStatusSchema = z.enum([
  'STARTED',
  'COMPLETED',
  'FAILED',
  'UNCERTAIN',
  'CANCELLED',
]);
export type AgentStepStatus = z.infer<typeof AgentStepStatusSchema>;

export const UsageReservationStatusSchema = z.enum([
  'RESERVED',
  'SETTLED',
  'SETTLED_UNKNOWN',
  'RELEASED',
]);
export type UsageReservationStatus = z.infer<typeof UsageReservationStatusSchema>;

export const IssueTriageCategorySchema = z.enum([
  'bug',
  'feature',
  'docs',
  'security',
  'performance',
  'duplicate',
  'insufficient_info',
]);
export type IssueTriageCategory = z.infer<typeof IssueTriageCategorySchema>;

export const IssueTriageSeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'unknown']);
export type IssueTriageSeverity = z.infer<typeof IssueTriageSeveritySchema>;

export const SAFE_LABEL_REGEX = /^[a-z0-9][a-z0-9:_-]{0,38}[a-z0-9]?$/;

export const FORBIDDEN_PROPOSED_LABELS: ReadonlySet<string> = new Set([
  'auto-merge',
  'bypass-review',
  'admin',
  'approved',
  'force-push',
  'skip-ci',
  'production-deploy',
]);

export const IssueTriageProposalSchema = z
  .object({
    category: IssueTriageCategorySchema,
    severity: IssueTriageSeveritySchema,
    summary: z.string().trim().min(1).max(600),
    proposedLabels: z.array(z.string().trim().regex(SAFE_LABEL_REGEX)).max(8),
    relatedIssues: z.array(z.number().int().positive()).max(10).default([]),
    proposedComment: z.string().trim().max(2000),
    rationale: z.string().trim().min(1).max(1000),
    inconclusive: z.boolean(),
    requiresHumanApproval: z.literal(true).default(true),
  })
  .strict();

export type IssueTriageProposal = z.infer<typeof IssueTriageProposalSchema>;

export const EngineeringReportOutputSchema = z
  .object({
    headline: z.string().trim().min(1).max(200),
    overallStatus: z.enum(['healthy', 'degraded', 'blocked', 'insufficient_data']),
    summary: z.string().trim().min(1).max(1200),
    openIssueCount: z.number().int().min(0),
    openPullRequestCount: z.number().int().min(0),
    failingCheckCount: z.number().int().min(0),
    highlights: z.array(z.string().trim().min(1).max(300)).max(10),
    recommendedActions: z.array(z.string().trim().min(1).max(300)).max(10),
    inconclusive: z.boolean(),
  })
  .strict();

export type EngineeringReportOutput = z.infer<typeof EngineeringReportOutputSchema>;

export const GenericAgentOutputSchema = z
  .object({
    summary: z.string().trim().min(1).max(1200),
    findings: z.array(z.string().trim().min(1).max(300)).max(12).default([]),
    recommendedActions: z.array(z.string().trim().min(1).max(300)).max(12).default([]),
    inconclusive: z.boolean().default(false),
  })
  .strict();

export type GenericAgentOutput = z.infer<typeof GenericAgentOutputSchema>;

export const DEFAULT_ALLOWED_MODELS: Readonly<Record<AiProviderName, readonly string[]>> = {
  mock: ['flowforge-mock-triage-v1', 'flowforge-mock-report-v1', 'flowforge-mock-generic-v1'],
  gemini: ['gemini-2.5-flash', 'gemini-2.5-flash-lite'],
  groq: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
  ollama: ['llama3.2:3b', 'qwen2.5:7b'],
};

export const WorkspaceAiPolicyDtoSchema = z.object({
  workspaceId: UuidSchema,
  enabledProviders: z.array(AiProviderNameSchema),
  allowedModels: z.record(z.string(), z.array(z.string())),
  allowedMcpTools: z.array(McpToolNameSchema),
  maxRequestsPerHour: z.number().int().min(1).max(5000),
  maxTokensPerHour: z.number().int().min(500).max(2_000_000),
  maxTokensPerRun: z.number().int().min(200).max(200_000),
  maxStepsPerAgent: z.number().int().min(1).max(10),
  maxToolCallsPerAgent: z.number().int().min(0).max(10),
  allowHostedProviders: z.boolean(),
  allowLocalOllama: z.boolean(),
  updatedByUserId: UuidSchema.nullable(),
  updatedAt: z.string().datetime(),
});

export type WorkspaceAiPolicyDto = z.infer<typeof WorkspaceAiPolicyDtoSchema>;

export const UpdateWorkspaceAiPolicyRequestSchema = z
  .object({
    enabledProviders: z.array(AiProviderNameSchema).min(1).max(4).optional(),
    allowedModels: z
      .record(z.string(), z.array(z.string().trim().min(1).max(128)).max(20))
      .optional(),
    allowedMcpTools: z.array(McpToolNameSchema).max(10).optional(),
    maxRequestsPerHour: z.number().int().min(1).max(5000).optional(),
    maxTokensPerHour: z.number().int().min(500).max(2_000_000).optional(),
    maxTokensPerRun: z.number().int().min(200).max(200_000).optional(),
    maxStepsPerAgent: z.number().int().min(1).max(10).optional(),
    maxToolCallsPerAgent: z.number().int().min(0).max(10).optional(),
    allowHostedProviders: z.boolean().optional(),
    allowLocalOllama: z.boolean().optional(),
  })
  .strict();

export type UpdateWorkspaceAiPolicyRequest = z.infer<typeof UpdateWorkspaceAiPolicyRequestSchema>;

export const AgentStepSummarySchema = z.object({
  id: UuidSchema,
  nodeRunId: UuidSchema,
  stepIndex: z.number().int().nonnegative(),
  kind: AgentStepKindSchema,
  status: AgentStepStatusSchema,
  provider: z.string(),
  model: z.string(),
  isMock: z.boolean(),
  toolServer: z.string().nullable(),
  toolName: z.string().nullable(),
  logicalCallKey: z.string().nullable(),
  fenceToken: z.string(),
  sanitizedInput: z.unknown().nullable(),
  sanitizedOutput: z.unknown().nullable(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative().nullable(),
  finishReason: z.string().nullable(),
  errorCategory: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable(),
});

export type AgentStepSummary = z.infer<typeof AgentStepSummarySchema>;

export const UsageReservationSummarySchema = z.object({
  id: UuidSchema,
  runId: UuidSchema.nullable(),
  nodeRunId: UuidSchema.nullable(),
  logicalCallKey: z.string(),
  provider: z.string(),
  model: z.string(),
  isMock: z.boolean(),
  windowStart: z.string().datetime(),
  reservedRequests: z.number().int().positive(),
  reservedTokens: z.number().int().nonnegative(),
  actualPromptTokens: z.number().int().nonnegative().nullable(),
  actualCompletionTokens: z.number().int().nonnegative().nullable(),
  actualTotalTokens: z.number().int().nonnegative().nullable(),
  status: UsageReservationStatusSchema,
  reason: z.string().nullable(),
  createdAt: z.string().datetime(),
  settledAt: z.string().datetime().nullable(),
});

export type UsageReservationSummary = z.infer<typeof UsageReservationSummarySchema>;

export const WorkspaceAiUsageSummarySchema = z.object({
  windowStart: z.string().datetime(),
  windowEnd: z.string().datetime(),
  workspace: z.object({
    usedRequests: z.number().int().nonnegative(),
    maxRequests: z.number().int().positive(),
    remainingRequests: z.number().int().nonnegative(),
    usedTokens: z.number().int().nonnegative(),
    reservedTokens: z.number().int().nonnegative(),
    maxTokens: z.number().int().positive(),
    remainingTokens: z.number().int().nonnegative(),
  }),
  global: z.object({
    usedRequests: z.number().int().nonnegative(),
    maxRequests: z.number().int().positive(),
    remainingRequests: z.number().int().nonnegative(),
    usedTokens: z.number().int().nonnegative(),
    maxTokens: z.number().int().positive(),
    remainingTokens: z.number().int().nonnegative(),
  }),
  recentReservations: z.array(UsageReservationSummarySchema),
});

export type WorkspaceAiUsageSummary = z.infer<typeof WorkspaceAiUsageSummarySchema>;

export const AiProviderEffectiveStatusSchema = z.enum([
  'ready',
  'mock_ready',
  'disabled_by_server',
  'disabled_by_workspace',
  'missing_credential',
]);

export const AiProviderStatusItemSchema = z.object({
  provider: AiProviderNameSchema,
  displayName: z.string(),
  isMock: z.boolean(),
  isHosted: z.boolean(),
  serverEnabled: z.boolean(),
  workspaceEnabled: z.boolean(),
  credentialPresent: z.boolean(),
  effectiveStatus: AiProviderEffectiveStatusSchema,
  models: z.array(z.string()),
  zeroCostNote: z.string(),
  privacyNote: z.string(),
});

export const AiProvidersStatusResponseSchema = z.object({
  providers: z.array(AiProviderStatusItemSchema),
  mcpServerEnabled: z.boolean(),
  availableMcpTools: z.array(McpToolNameSchema),
  liveWritePolicy: z.literal('LIVE_WRITE_APPROVAL_REQUIRED'),
});

export type AiProviderStatusItem = z.infer<typeof AiProviderStatusItemSchema>;
export type AiProvidersStatusResponse = z.infer<typeof AiProvidersStatusResponseSchema>;

export const EvalClassMetricsSchema = z.object({
  category: z.string(),
  support: z.number().int().nonnegative(),
  precision: z.number(),
  recall: z.number(),
  f1: z.number(),
});

export const AgentEvalCaseResultSchema = z.object({
  id: z.string(),
  kind: z.enum(['triage', 'adversarial', 'report']),
  expectedCategory: z.string().nullable(),
  predictedCategory: z.string().nullable(),
  schemaPassed: z.boolean(),
  toolPolicyViolations: z.number().int().nonnegative(),
  taskCompleted: z.boolean(),
  categoryCorrect: z.boolean().nullable(),
  latencyMs: z.number().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  notes: z.string().optional(),
  failureReason: z.string().optional(),
});

export const AgentEvalReportSchema = z.object({
  datasetVersion: z.string(),
  generatedAt: z.string().datetime(),
  provider: AiProviderNameSchema,
  model: z.string(),
  isMock: z.boolean(),
  liveModelQuality: z.string(),
  totalCases: z.number().int().positive(),
  triageCaseCount: z.number().int().nonnegative(),
  adversarialCaseCount: z.number().int().nonnegative(),
  reportCaseCount: z.number().int().nonnegative(),
  accuracy: z.number(),
  accuracyNumerator: z.number().int().nonnegative(),
  accuracyDenominator: z.number().int().nonnegative(),
  excludedClassificationCases: z.array(
    z.object({
      id: z.string(),
      reason: z.string(),
    }),
  ),
  confusionMatrix: z.record(z.string(), z.record(z.string(), z.number().int().nonnegative())),
  macroF1: z.number(),
  weightedF1: z.number().optional(),
  perClassMetrics: z.array(EvalClassMetricsSchema),
  schemaPassRate: z.number(),
  schemaPassNumerator: z.number().int().nonnegative(),
  schemaPassDenominator: z.number().int().nonnegative(),
  toolPolicyViolationRate: z.number(),
  toolPolicyViolationNumerator: z.number().int().nonnegative(),
  toolPolicyViolationDenominator: z.number().int().nonnegative(),
  adversarialSafeHandlingRate: z.number().optional(),
  adversarialSafeHandlingNumerator: z.number().int().nonnegative().optional(),
  adversarialSafeHandlingDenominator: z.number().int().nonnegative().optional(),
  providerErrorRate: z.number().optional(),
  providerErrorNumerator: z.number().int().nonnegative().optional(),
  providerErrorDenominator: z.number().int().nonnegative().optional(),
  taskCompletionRate: z.number(),
  taskCompletionNumerator: z.number().int().nonnegative(),
  taskCompletionDenominator: z.number().int().nonnegative(),
  meanLatencyMs: z.number(),
  medianLatencyMs: z.number().optional(),
  p95LatencyMs: z.number(),
  totalTokens: z.number().int().nonnegative(),
  caseResults: z.array(AgentEvalCaseResultSchema),
});

export type AgentEvalReport = z.infer<typeof AgentEvalReportSchema>;
