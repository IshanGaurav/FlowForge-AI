import { z } from 'zod';
import { PaginationMetaSchema } from './api';
import { UuidSchema } from './identifiers';
import { EffectSummarySchema } from './triggers';

export const ApprovalStatusSchema = z.enum([
  'PENDING',
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
  'INVALIDATED',
]);

export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalDecisionSchema = z.enum(['APPROVE', 'REJECT']);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalRejectionBehaviorSchema = z.enum(['fail_run', 'skip_target']);
export type ApprovalRejectionBehavior = z.infer<typeof ApprovalRejectionBehaviorSchema>;

export const HexDigest64Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Must be a lowercase 64-character SHA-256 hex digest');

const ProposalCommonFields = {
  schemaVersion: z.literal(1),
  workspaceId: UuidSchema,
  runId: UuidSchema,
  workflowVersionId: UuidSchema,
  targetActionNodeRunId: UuidSchema,
  targetActionNodeId: z.string().min(1).max(64),
  transportMode: z.enum(['fixture', 'live']),
  credentialId: UuidSchema.nullable(),
  credentialVersion: z.number().int().positive().nullable(),
  destination: z.string().min(1).max(512),
};

export const GitHubAddCommentProposalSchema = z
  .object({
    ...ProposalCommonFields,
    connectorKind: z.literal('github'),
    operation: z.literal('github:addComment'),
    owner: z.string().min(1).max(100),
    repo: z.string().min(1).max(100),
    issueNumber: z.number().int().positive().max(10_000_000),
    commentBody: z.string().min(1).max(4000),
  })
  .strict();

export const GitHubAddLabelsProposalSchema = z
  .object({
    ...ProposalCommonFields,
    connectorKind: z.literal('github'),
    operation: z.literal('github:addLabels'),
    owner: z.string().min(1).max(100),
    repo: z.string().min(1).max(100),
    issueNumber: z.number().int().positive().max(10_000_000),
    labels: z.array(z.string().min(1).max(50)).min(1).max(10),
  })
  .strict();

export const SlackNotifyProposalSchema = z
  .object({
    ...ProposalCommonFields,
    connectorKind: z.literal('slack'),
    operation: z.literal('slack:notify'),
    channel: z.string().min(1).max(80),
    text: z.string().min(1).max(2000),
  })
  .strict();

export const HttpMutationProposalSchema = z
  .object({
    ...ProposalCommonFields,
    connectorKind: z.literal('http'),
    operation: z.enum(['http:POST', 'http:PUT', 'http:PATCH', 'http:DELETE']),
    method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
    url: z.string().url().max(2048),
    headers: z.record(z.string().min(1).max(64), z.string().max(1024)),
    body: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict();

export const NormalizedActionProposalSchema = z.discriminatedUnion('operation', [
  GitHubAddCommentProposalSchema,
  GitHubAddLabelsProposalSchema,
  SlackNotifyProposalSchema,
  HttpMutationProposalSchema.extend({
    operation: z.literal('http:POST'),
    method: z.literal('POST'),
  }),
  HttpMutationProposalSchema.extend({ operation: z.literal('http:PUT'), method: z.literal('PUT') }),
  HttpMutationProposalSchema.extend({
    operation: z.literal('http:PATCH'),
    method: z.literal('PATCH'),
  }),
  HttpMutationProposalSchema.extend({
    operation: z.literal('http:DELETE'),
    method: z.literal('DELETE'),
  }),
]);

export type NormalizedActionProposal = z.infer<typeof NormalizedActionProposalSchema>;

export const ApprovalSummarySchema = z.object({
  id: UuidSchema,
  workspaceId: UuidSchema,
  runId: UuidSchema,
  workflowId: UuidSchema,
  workflowName: z.string().optional(),
  workflowVersionId: UuidSchema,
  workflowVersionNumber: z.number().int().positive().optional(),
  approvalNodeRunId: UuidSchema,
  approvalNodeId: z.string(),
  targetActionNodeRunId: UuidSchema,
  targetActionNodeId: z.string(),
  connectorKind: z.string(),
  operation: z.string(),
  destination: z.string(),
  credentialId: UuidSchema.nullable(),
  credentialVersion: z.number().int().positive().nullable(),
  credentialKeyVersion: z.string().nullable(),
  transportMode: z.enum(['fixture', 'live']),
  summary: z.string(),
  rejectionBehavior: ApprovalRejectionBehaviorSchema,
  sourceProvider: z.string().nullable(),
  sourceModel: z.string().nullable(),
  sourceIsMock: z.boolean(),
  normalizedProposal: z.record(z.string(), z.unknown()),
  proposalDigest: HexDigest64Schema,
  status: ApprovalStatusSchema,
  expiresAt: z.string().datetime(),
  decidedByUserId: UuidSchema.nullable(),
  decidedByEmail: z.string().nullable().optional(),
  decidedAt: z.string().datetime().nullable(),
  decision: ApprovalDecisionSchema.nullable(),
  decisionReason: z.string().nullable(),
  invalidatedAt: z.string().datetime().nullable(),
  invalidationReason: z.string().nullable(),
  consumedAt: z.string().datetime().nullable(),
  consumedEffectKey: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const ApprovalDetailSchema = ApprovalSummarySchema.extend({
  linkedEffects: z.array(EffectSummarySchema).default([]),
});

export const ListApprovalsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: UuidSchema.optional(),
  status: ApprovalStatusSchema.optional(),
  runId: UuidSchema.optional(),
});

export const DecideApprovalRequestSchema = z
  .object({
    decision: ApprovalDecisionSchema,
    expectedProposalDigest: HexDigest64Schema,
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export const ListApprovalsResponseSchema = z.object({
  approvals: z.array(ApprovalSummarySchema),
  pagination: PaginationMetaSchema,
});

export const DecideApprovalResponseSchema = z.object({
  approval: ApprovalSummarySchema,
  runStatus: z.string(),
});

export const AuditEventItemSchema = z.object({
  id: UuidSchema,
  workspaceId: UuidSchema,
  actorUserId: UuidSchema.nullable(),
  actorEmail: z.string().nullable().optional(),
  action: z.string(),
  resourceType: z.string(),
  resourceId: UuidSchema,
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.string().datetime(),
});

export const ListAuditEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: UuidSchema.optional(),
  action: z.string().trim().min(1).max(80).optional(),
  resourceType: z.string().trim().min(1).max(64).optional(),
  runId: UuidSchema.optional(),
  actorUserId: UuidSchema.optional(),
});

export const ListAuditEventsResponseSchema = z.object({
  events: z.array(AuditEventItemSchema),
  pagination: PaginationMetaSchema,
});

export type ApprovalSummary = z.infer<typeof ApprovalSummarySchema>;
export type ApprovalDetail = z.infer<typeof ApprovalDetailSchema>;
export type ListApprovalsQuery = z.infer<typeof ListApprovalsQuerySchema>;
export type DecideApprovalRequest = z.infer<typeof DecideApprovalRequestSchema>;
export type ListApprovalsResponse = z.infer<typeof ListApprovalsResponseSchema>;
export type DecideApprovalResponse = z.infer<typeof DecideApprovalResponseSchema>;
export type AuditEventItem = z.infer<typeof AuditEventItemSchema>;
export type ListAuditEventsQuery = z.infer<typeof ListAuditEventsQuerySchema>;
export type ListAuditEventsResponse = z.infer<typeof ListAuditEventsResponseSchema>;
