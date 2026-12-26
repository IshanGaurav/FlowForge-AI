import { z } from 'zod';
import { UuidSchema } from './identifiers';
import { GITHUB_REPO_PATTERN } from './credentials';

export const EffectStatusSchema = z.enum([
  'INTENT_RECORDED',
  'IN_FLIGHT',
  'CONFIRMED',
  'DEFINITELY_FAILED',
  'NEEDS_REVIEW',
]);

export type EffectStatus = z.infer<typeof EffectStatusSchema>;

export const WebhookDeliveryStatusSchema = z.enum(['ACCEPTED', 'IGNORED', 'REJECTED', 'CONFLICT']);
export type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatusSchema>;

export const ReconciliationLogEntrySchema = z.object({
  at: z.string().datetime(),
  source: z.string(),
  status: z.enum(['confirmed', 'not_found', 'uncertain']),
  externalRef: z.string().nullable().optional(),
  note: z.string().max(240),
});

export const EffectSummarySchema = z.object({
  id: UuidSchema,
  workspaceId: UuidSchema,
  runId: UuidSchema,
  nodeRunId: UuidSchema,
  logicalEffectKey: z.string(),
  connectorKind: z.string(),
  action: z.string(),
  transportMode: z.string(),
  requestDigest: z.string(),
  status: EffectStatusSchema,
  externalRef: z.string().nullable(),
  sanitizedMeta: z.record(z.string(), z.unknown()),
  outcome: z.unknown().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  reconciliationCount: z.number().int().nonnegative(),
  reconciliationLog: z.array(ReconciliationLogEntrySchema),
  sentAt: z.string().datetime().nullable(),
  resolvedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type EffectSummary = z.infer<typeof EffectSummarySchema>;

export const TriggerTypeSchema = z.enum(['MANUAL', 'WEBHOOK', 'SCHEDULE']);
export type TriggerType = z.infer<typeof TriggerTypeSchema>;

export const GitHubWebhookTriggerConfigSchema = z
  .object({
    source: z.literal('github').default('github'),
    events: z
      .array(z.enum(['issues', 'pull_request', 'ping']))
      .min(1)
      .max(10)
      .default(['issues']),
    actions: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    repository: z.string().trim().regex(GITHUB_REPO_PATTERN, 'Expected owner/repo').optional(),
    installationId: z.string().trim().regex(/^\d+$/).max(32).optional(),
  })
  .strict();

export const ScheduleTriggerConfigSchema = z
  .object({
    cron: z
      .string()
      .trim()
      .min(9)
      .max(100)
      .regex(/^[0-9*/,\- ]+$/, 'Cron must use standard 5-field ASCII characters'),
    timeZone: z.literal('UTC').default('UTC'),
    maxCatchUp: z.number().int().min(0).max(5).default(1),
    defaultInput: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

export const CreateTriggerRequestSchema = z
  .object({
    type: z.enum(['WEBHOOK', 'SCHEDULE']),
    name: z.string().trim().min(2).max(120),
    workflowVersionId: UuidSchema,
    enabled: z.boolean().default(true),
    credentialId: UuidSchema.nullable().optional(),
    config: z.record(z.string(), z.unknown()),
  })
  .strict();

export const UpdateTriggerRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    workflowVersionId: UuidSchema.optional(),
    enabled: z.boolean().optional(),
    credentialId: UuidSchema.nullable().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const TriggerSummarySchema = z.object({
  id: UuidSchema,
  workspaceId: UuidSchema,
  workflowId: UuidSchema,
  workflowVersionId: UuidSchema,
  workflowVersionNumber: z.number().int().positive(),
  type: TriggerTypeSchema,
  name: z.string(),
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()),
  credentialId: UuidSchema.nullable(),
  credentialLabel: z.string().nullable(),
  webhookEndpointPath: z.string().nullable(),
  timeZone: z.string(),
  nextDueAt: z.string().datetime().nullable(),
  lastTriggeredAt: z.string().datetime().nullable(),
  skippedCount: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const WebhookDeliverySummarySchema = z.object({
  id: UuidSchema,
  workspaceId: UuidSchema,
  source: z.string(),
  connectionId: UuidSchema,
  externalDeliveryId: z.string(),
  eventName: z.string(),
  eventAction: z.string().nullable(),
  repository: z.string().nullable(),
  installationId: z.string().nullable(),
  payloadDigest: z.string(),
  status: WebhookDeliveryStatusSchema,
  errorCode: z.string().nullable(),
  receivedAt: z.string().datetime(),
});

export const ReconcileEffectResponseSchema = z.object({
  effect: EffectSummarySchema,
  reconciliationStatus: z.enum(['confirmed', 'not_found', 'uncertain']),
  note: z.string(),
});

export type CreateTriggerRequest = z.infer<typeof CreateTriggerRequestSchema>;
export type UpdateTriggerRequest = z.infer<typeof UpdateTriggerRequestSchema>;
export type TriggerSummary = z.infer<typeof TriggerSummarySchema>;
export type WebhookDeliverySummary = z.infer<typeof WebhookDeliverySummarySchema>;
export type ReconcileEffectResponse = z.infer<typeof ReconcileEffectResponseSchema>;
