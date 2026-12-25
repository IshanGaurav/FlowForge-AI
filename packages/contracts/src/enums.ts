import { z } from 'zod';

export const MembershipRoleSchema = z.enum(['OWNER', 'EDITOR', 'APPROVER', 'VIEWER']);

export const WorkflowRunStatusSchema = z.enum([
  'QUEUED',
  'RUNNING',
  'WAITING_APPROVAL',
  'SUCCEEDED',
  'FAILED',
  'CANCEL_REQUESTED',
  'CANCELLED',
  'NEEDS_REVIEW',
]);

export const NodeRunStatusSchema = z.enum([
  'PENDING',
  'READY',
  'RUNNING',
  'SUCCEEDED',
  'RETRY_WAIT',
  'WAITING_APPROVAL',
  'FAILED',
  'NEEDS_REVIEW',
  'CANCELLED',
  'SKIPPED',
]);

export const NodeTypeSchema = z.enum([
  'manualTrigger',
  'webhookTrigger',
  'scheduleTrigger',
  'transform',
  'condition',
  'join',
  'githubRead',
  'githubAction',
  'httpRequest',
  'slackNotify',
  'aiAgent',
  'humanApproval',
  'output',
]);

export const DependencyStatusSchema = z.enum(['up', 'down']);

export type MembershipRole = z.infer<typeof MembershipRoleSchema>;
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;
export type NodeRunStatus = z.infer<typeof NodeRunStatusSchema>;
export type NodeType = z.infer<typeof NodeTypeSchema>;
export type DependencyStatus = z.infer<typeof DependencyStatusSchema>;
