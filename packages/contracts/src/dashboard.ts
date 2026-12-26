import { z } from 'zod';
import { WorkspaceIdSchema } from './identifiers';
import { WorkflowRunSummarySchema } from './runs';

export const WorkspaceRunCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
});

export const WorkspaceDashboardSummarySchema = z.object({
  workspaceId: WorkspaceIdSchema,
  workflowCount: z.number().int().nonnegative(),
  publishedWorkflowCount: z.number().int().nonnegative(),
  archivedWorkflowCount: z.number().int().nonnegative(),
  memberCount: z.number().int().nonnegative(),
  runCounts: WorkspaceRunCountsSchema,
  recentRuns: z.array(WorkflowRunSummarySchema),
});

export type WorkspaceRunCounts = z.infer<typeof WorkspaceRunCountsSchema>;
export type WorkspaceDashboardSummary = z.infer<typeof WorkspaceDashboardSummarySchema>;
