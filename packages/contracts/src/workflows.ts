import { z } from 'zod';
import {
  NodeIdSchema,
  WorkflowIdSchema,
  WorkflowVersionIdSchema,
  WorkspaceIdSchema,
} from './identifiers';
import { WorkflowRunStatusSchema } from './enums';
import {
  GraphValidationSummarySchema,
  WORKFLOW_MAX_NODES,
  WorkflowDefinitionSchema,
} from './workflow-graph';

export const WORKFLOW_LAYOUT_SCHEMA_VERSION = 1 as const;
export const WORKFLOW_MAX_LAYOUT_BYTES = 65_536; // 64 KiB

export const NodePositionSchema = z
  .object({
    x: z.number().finite().min(-100_000).max(100_000),
    y: z.number().finite().min(-100_000).max(100_000),
  })
  .strict();

export const WorkflowViewportSchema = z
  .object({
    x: z.number().finite().min(-100_000).max(100_000),
    y: z.number().finite().min(-100_000).max(100_000),
    zoom: z.number().finite().min(0.1).max(4),
  })
  .strict();

/**
 * Presentation/layout metadata kept strictly separate from the canonical executable
 * workflow definition and its SHA-256 digest.
 */
export const WorkflowLayoutSchema = z
  .object({
    schemaVersion: z.literal(WORKFLOW_LAYOUT_SCHEMA_VERSION),
    nodes: z
      .record(NodeIdSchema, NodePositionSchema)
      .refine(
        (nodes) => Object.keys(nodes).length <= WORKFLOW_MAX_NODES,
        `Layout cannot contain more than ${WORKFLOW_MAX_NODES} nodes`,
      ),
    viewport: WorkflowViewportSchema.optional(),
  })
  .strict();

export const WorkflowNameSchema = z
  .string()
  .trim()
  .min(1, 'Workflow name is required')
  .max(120, 'Workflow name must not exceed 120 characters');

export const WorkflowDescriptionSchema = z.string().trim().max(1000).nullable().optional();

export const CreateWorkflowSchema = z.object({
  name: WorkflowNameSchema,
  description: WorkflowDescriptionSchema,
  draftDefinition: WorkflowDefinitionSchema.optional(),
  draftLayout: WorkflowLayoutSchema.nullable().optional(),
});

export const UpdateWorkflowSchema = z
  .object({
    expectedDraftRevision: z.number().int().min(1),
    name: WorkflowNameSchema.optional(),
    description: WorkflowDescriptionSchema,
    draftDefinition: z.unknown().optional(),
    draftLayout: WorkflowLayoutSchema.nullable().optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.description !== undefined ||
      data.draftDefinition !== undefined ||
      data.draftLayout !== undefined,
    {
      message:
        'At least one field (name, description, draftDefinition, or draftLayout) must be provided',
    },
  );

export const PublishWorkflowSchema = z.object({
  expectedDraftRevision: z.number().int().min(1),
});

export const ValidateWorkflowRequestSchema = z.object({
  definition: z.unknown().optional(),
});

export const WorkflowListStatusFilterSchema = z.enum(['all', 'draft', 'published', 'archived']);

export const ListWorkflowsQuerySchema = z.object({
  cursor: z.string().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(120).optional(),
  status: WorkflowListStatusFilterSchema.optional(),
  includeArchived: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

export const WorkflowVersionSummarySchema = z.object({
  id: WorkflowVersionIdSchema,
  workspaceId: WorkspaceIdSchema,
  workflowId: WorkflowIdSchema,
  version: z.number().int().positive(),
  digest: z.string().length(64),
  publishedByUserId: z.string().uuid().nullable(),
  publishedAt: z.string(),
  definition: z.unknown(),
  layout: WorkflowLayoutSchema.nullable(),
});

export const WorkflowSummarySchema = z.object({
  id: WorkflowIdSchema,
  workspaceId: WorkspaceIdSchema,
  name: z.string(),
  description: z.string().nullable(),
  draftRevision: z.number().int().positive(),
  activeVersionId: WorkflowVersionIdSchema.nullable(),
  activeVersionNumber: z.number().int().positive().nullable(),
  archivedAt: z.string().nullable(),
  latestRunStatus: WorkflowRunStatusSchema.nullable().optional(),
  latestRunAt: z.string().nullable().optional(),
  runCount: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const WorkflowDetailSchema = WorkflowSummarySchema.extend({
  draftDefinition: z.unknown(),
  draftLayout: WorkflowLayoutSchema.nullable(),
  createdByUserId: z.string().uuid().nullable(),
});

export const PublishWorkflowResponseSchema = z.object({
  version: WorkflowVersionSummarySchema,
  validation: GraphValidationSummarySchema,
  workflow: WorkflowDetailSchema,
});

export type NodePosition = z.infer<typeof NodePositionSchema>;
export type WorkflowViewport = z.infer<typeof WorkflowViewportSchema>;
export type WorkflowLayout = z.infer<typeof WorkflowLayoutSchema>;
export type WorkflowListStatusFilter = z.infer<typeof WorkflowListStatusFilterSchema>;
export type CreateWorkflowRequest = z.infer<typeof CreateWorkflowSchema>;
export type UpdateWorkflowRequest = z.infer<typeof UpdateWorkflowSchema>;
export type PublishWorkflowRequest = z.infer<typeof PublishWorkflowSchema>;
export type ListWorkflowsQuery = z.infer<typeof ListWorkflowsQuerySchema>;
export type WorkflowSummary = z.infer<typeof WorkflowSummarySchema>;
export type WorkflowDetail = z.infer<typeof WorkflowDetailSchema>;
export type WorkflowVersionSummary = z.infer<typeof WorkflowVersionSummarySchema>;
export type PublishWorkflowResponse = z.infer<typeof PublishWorkflowResponseSchema>;
