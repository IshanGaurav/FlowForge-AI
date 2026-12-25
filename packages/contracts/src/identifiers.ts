import { z } from 'zod';

export const UuidSchema = z.uuid();

export const UserIdSchema = UuidSchema;
export const SessionIdSchema = UuidSchema;
export const WorkspaceIdSchema = UuidSchema;
export const WorkflowIdSchema = UuidSchema;
export const WorkflowVersionIdSchema = UuidSchema;
export const WorkflowRunIdSchema = UuidSchema;
export const NodeRunIdSchema = UuidSchema;
export const RequestIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[a-zA-Z0-9._-]+$/, 'Request ID contains invalid characters');

export const NodeIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/,
    'Node ID must start with alphanumeric and contain only alphanumeric, hyphen, or underscore characters',
  );

export const WorkspaceSlugSchema = z
  .string()
  .min(3)
  .max(63)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'Workspace slug must be lowercase alphanumeric words separated by single hyphens',
  );

export type UserId = z.infer<typeof UserIdSchema>;
export type SessionId = z.infer<typeof SessionIdSchema>;
export type WorkspaceId = z.infer<typeof WorkspaceIdSchema>;
export type WorkflowId = z.infer<typeof WorkflowIdSchema>;
export type WorkflowVersionId = z.infer<typeof WorkflowVersionIdSchema>;
export type WorkflowRunId = z.infer<typeof WorkflowRunIdSchema>;
export type NodeRunId = z.infer<typeof NodeRunIdSchema>;
export type NodeId = z.infer<typeof NodeIdSchema>;
export type RequestId = z.infer<typeof RequestIdSchema>;
export type WorkspaceSlug = z.infer<typeof WorkspaceSlugSchema>;
