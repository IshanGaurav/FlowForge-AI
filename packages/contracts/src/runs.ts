import { z } from 'zod';
import { NodeRunStatusSchema, NodeTypeSchema, WorkflowRunStatusSchema } from './enums';
import { UuidSchema } from './identifiers';
import { PaginationMetaSchema } from './api';
import { WorkflowLayoutSchema } from './workflows';
import { EffectSummarySchema } from './triggers';
import { AgentStepSummarySchema } from './agent';
import { ApprovalSummarySchema } from './approvals';

export const WORKFLOW_EXECUTION_QUEUE_NAME = 'flowforge-workflow-nodes' as const;

export const SSE_EVENT_EXECUTION = 'execution_event' as const;
export const SSE_EVENT_RUN_TERMINAL = 'run_terminal' as const;
export const SSE_EVENT_ACCESS_REVOKED = 'access_revoked' as const;
export const SSE_EVENT_STREAM_END = 'stream_end' as const;

export const RUN_INPUT_MAX_BYTES = 65_536; // 64 KiB
export const NODE_OUTPUT_MAX_BYTES = 65_536; // 64 KiB
export const EVENT_PAYLOAD_MAX_BYTES = 16_384; // 16 KiB

/**
 * BullMQ 6 forbids colons (`:`) in custom job IDs.
 * Deterministic job ID format derived from the logical NodeRun ID and dispatch generation.
 */
export function buildWorkflowNodeJobId(nodeRunId: string, dispatchGeneration: number): string {
  return `node-${nodeRunId}-gen-${dispatchGeneration}`;
}

/**
 * Minimal queue transport payload. Intentionally excludes passwords, credentials,
 * session data, and full workflow inputs. Workers always reload authoritative state
 * from PostgreSQL.
 */
export const TraceparentSchema = z
  .string()
  .regex(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/, 'Invalid W3C traceparent header')
  .refine(
    (v) =>
      v.slice(3, 35) !== '00000000000000000000000000000000' &&
      v.slice(36, 52) !== '0000000000000000',
    'Traceparent must not use all-zero trace or span IDs',
  );

export const WorkflowNodeJobPayloadSchema = z
  .object({
    workspaceId: UuidSchema,
    runId: UuidSchema,
    nodeRunId: UuidSchema,
    dispatchGeneration: z.number().int().min(1),
    traceparent: TraceparentSchema.optional(),
  })
  .strict();

export type WorkflowNodeJobPayload = z.infer<typeof WorkflowNodeJobPayloadSchema>;

export const EdgeRunStateSchema = z.enum(['UNRESOLVED', 'ACTIVE', 'INACTIVE']);
export const NodeAttemptStatusSchema = z.enum([
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'TIMED_OUT',
  'LEASE_LOST',
  'CANCELLED',
]);
export const OutboxStatusSchema = z.enum(['PENDING', 'CLAIMED', 'DISPATCHED', 'FAILED']);
export const TriggerKindSchema = z.enum(['MANUAL', 'WEBHOOK', 'SCHEDULE']);
export const ExecutionErrorClassSchema = z.enum([
  'TRANSIENT',
  'PERMANENT',
  'DEPENDENCY_UNAVAILABLE',
  'TIMEOUT',
  'LEASE_LOST',
  'CANCELLED',
  'UNKNOWN_UNSAFE',
]);

export type EdgeRunState = z.infer<typeof EdgeRunStateSchema>;
export type NodeAttemptStatus = z.infer<typeof NodeAttemptStatusSchema>;
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;
export type TriggerKind = z.infer<typeof TriggerKindSchema>;
export type ExecutionErrorClass = z.infer<typeof ExecutionErrorClassSchema>;

export const IdempotencyKeySchema = z
  .string()
  .trim()
  .min(1, 'Idempotency-Key cannot be empty')
  .max(128, 'Idempotency-Key must be at most 128 characters')
  .regex(/^[a-zA-Z0-9._:-]+$/, 'Idempotency-Key contains invalid characters');

export const CreateWorkflowRunRequestSchema = z
  .object({
    workflowVersionId: UuidSchema.optional(),
    input: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

export const RerunWorkflowRunRequestSchema = z
  .object({
    input: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const ListWorkflowRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: UuidSchema.optional(),
  workflowId: UuidSchema.optional(),
  status: WorkflowRunStatusSchema.optional(),
  createdAfter: z.string().datetime().optional(),
  createdBefore: z.string().datetime().optional(),
});

export const ListRunEventsQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const WorkflowRunSummarySchema = z.object({
  id: UuidSchema,
  workspaceId: UuidSchema,
  workflowId: UuidSchema,
  workflowName: z.string(),
  workflowVersionId: UuidSchema,
  workflowVersionNumber: z.number().int().positive(),
  initiatedByUserId: UuidSchema.nullable(),
  triggerType: TriggerKindSchema,
  triggerId: UuidSchema.nullable().optional(),
  triggerOccurrenceKey: z.string().nullable().optional(),
  webhookDeliveryId: UuidSchema.nullable().optional(),
  actorType: z.string().optional(),
  status: WorkflowRunStatusSchema,
  idempotencyKey: z.string().nullable(),
  traceId: z.string().nullable().optional(),
  parentRunId: UuidSchema.nullable(),
  stopReason: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  cancelRequestedAt: z.string().datetime().nullable(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const NodeAttemptSummarySchema = z.object({
  id: UuidSchema,
  attemptNo: z.number().int().positive(),
  dispatchGeneration: z.number().int().positive(),
  fenceToken: z.string(),
  workerId: z.string(),
  status: NodeAttemptStatusSchema,
  errorClass: ExecutionErrorClassSchema.nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});

export const NodeRunSummarySchema = z.object({
  id: UuidSchema,
  nodeId: z.string(),
  nodeType: NodeTypeSchema.or(z.string()),
  status: NodeRunStatusSchema,
  dispatchGeneration: z.number().int().positive(),
  attemptCount: z.number().int().nonnegative(),
  fenceToken: z.string(),
  leaseOwner: z.string().nullable(),
  leaseUntil: z.string().datetime().nullable(),
  nextAttemptAt: z.string().datetime().nullable(),
  output: z.unknown().nullable(),
  errorClass: ExecutionErrorClassSchema.nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  attempts: z.array(NodeAttemptSummarySchema),
});

export const EdgeRunSummarySchema = z.object({
  id: UuidSchema,
  fromNodeId: z.string(),
  toNodeId: z.string(),
  port: z.string(),
  state: EdgeRunStateSchema,
  resolvedAt: z.string().datetime().nullable(),
});

export const WorkflowRunDetailSchema = WorkflowRunSummarySchema.extend({
  input: z.record(z.string(), z.unknown()),
  workflowVersionDefinition: z.unknown(),
  workflowVersionLayout: WorkflowLayoutSchema.nullable(),
  nodeRuns: z.array(NodeRunSummarySchema),
  edgeRuns: z.array(EdgeRunSummarySchema),
  effects: z.array(EffectSummarySchema).default([]),
  agentSteps: z.array(AgentStepSummarySchema).default([]),
  approvals: z.array(ApprovalSummarySchema).default([]),
});

export const CreateWorkflowRunResponseSchema = z.object({
  run: WorkflowRunSummarySchema,
  idempotentReplay: z.boolean(),
});

export const ExecutionEventItemSchema = z.object({
  id: UuidSchema,
  seq: z.number().int().positive(),
  type: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().datetime(),
});

export const ListWorkflowRunsResponseSchema = z.object({
  runs: z.array(WorkflowRunSummarySchema),
  pagination: PaginationMetaSchema,
});

export const ListRunEventsResponseSchema = z.object({
  events: z.array(ExecutionEventItemSchema),
  nextAfterSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});

export type CreateWorkflowRunRequest = z.infer<typeof CreateWorkflowRunRequestSchema>;
export type RerunWorkflowRunRequest = z.infer<typeof RerunWorkflowRunRequestSchema>;
export type ListWorkflowRunsQuery = z.infer<typeof ListWorkflowRunsQuerySchema>;
export type ListRunEventsQuery = z.infer<typeof ListRunEventsQuerySchema>;
export type WorkflowRunSummary = z.infer<typeof WorkflowRunSummarySchema>;
export type NodeAttemptSummary = z.infer<typeof NodeAttemptSummarySchema>;
export type NodeRunSummary = z.infer<typeof NodeRunSummarySchema>;
export type EdgeRunSummary = z.infer<typeof EdgeRunSummarySchema>;
export type WorkflowRunDetail = z.infer<typeof WorkflowRunDetailSchema>;
export type CreateWorkflowRunResponse = z.infer<typeof CreateWorkflowRunResponseSchema>;
export type ExecutionEventItem = z.infer<typeof ExecutionEventItemSchema>;
export type ListWorkflowRunsResponse = z.infer<typeof ListWorkflowRunsResponseSchema>;
export type ListRunEventsResponse = z.infer<typeof ListRunEventsResponseSchema>;
