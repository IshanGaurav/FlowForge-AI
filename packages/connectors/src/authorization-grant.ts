import { timingSafeEqual } from 'node:crypto';
import {
  NormalizedActionProposalSchema,
  type NormalizedActionProposal,
} from '@flowforge/contracts';
import { ExecutionError, computeProposalDigest } from '@flowforge/engine';
import type { ConnectorTransportMode } from './types';

/**
 * Opaque, non-forgeable runtime authorization token issued strictly after a
 * persisted database approval row has passed transactional verification and
 * been bound to a durable `Effect` intent.
 *
 * Callers cannot fabricate a valid grant via plain objects or recomputed digests
 * because verification requires membership in the module-private `WeakMap`.
 */
export interface ConnectorAuthorizationGrant {
  readonly __brand: 'FlowForgeConnectorAuthorizationGrant';
  readonly approvalId: string;
  readonly effectId: string;
  readonly proposalDigest: string;
}

export interface MintConnectorAuthorizationGrantInput {
  readonly approvalId: string;
  readonly effectId: string;
  readonly decidedByUserId: string;
  readonly decidedAt: Date;
  readonly workspaceId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly logicalEffectKey: string;
  readonly transportMode: ConnectorTransportMode;
  readonly connectorKind: 'github' | 'slack' | 'http';
  readonly action: string;
  readonly proposal: NormalizedActionProposal;
  readonly proposalDigest: string;
}

interface InternalGrantRecord {
  readonly approvalId: string;
  readonly effectId: string;
  readonly decidedByUserId: string;
  readonly decidedAtMs: number;
  readonly workspaceId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly logicalEffectKey: string;
  readonly transportMode: ConnectorTransportMode;
  readonly connectorKind: 'github' | 'slack' | 'http';
  readonly action: string;
  readonly proposal: NormalizedActionProposal;
  readonly proposalDigest: string;
  used: boolean;
}

const GRANT_REGISTRY = new WeakMap<ConnectorAuthorizationGrant, InternalGrantRecord>();

function digestMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function assertNonEmpty(value: string, label: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_NOT_VALID',
      `Connector authorization grant requires non-empty ${label}.`,
    );
  }
}

/**
 * Mints a single-use, non-forgeable authorization grant backed by the private `WeakMap`.
 * Intended exclusively for the trusted server execution boundary after verifying a
 * persisted `APPROVED` database record and creating/updating its durable `Effect` row.
 */
export function mintConnectorAuthorizationGrant(
  input: MintConnectorAuthorizationGrantInput,
): ConnectorAuthorizationGrant {
  assertNonEmpty(input.approvalId, 'approvalId');
  assertNonEmpty(input.effectId, 'effectId');
  assertNonEmpty(input.decidedByUserId, 'decidedByUserId');
  assertNonEmpty(input.workspaceId, 'workspaceId');
  assertNonEmpty(input.runId, 'runId');
  assertNonEmpty(input.nodeId, 'nodeId');
  assertNonEmpty(input.logicalEffectKey, 'logicalEffectKey');

  if (!(input.decidedAt instanceof Date) || !Number.isFinite(input.decidedAt.getTime())) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_NOT_VALID',
      'Connector authorization grant requires a valid decidedAt timestamp.',
    );
  }

  const parsed = NormalizedActionProposalSchema.safeParse(input.proposal);
  if (!parsed.success) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_PROPOSAL_INVALID',
      'Proposal failed schema validation while minting authorization grant.',
    );
  }

  const computedDigest = computeProposalDigest(parsed.data);
  if (!digestMatches(input.proposalDigest, computedDigest)) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_DIGEST_MISMATCH',
      'Proposal digest does not match canonical normalized proposal.',
    );
  }

  if (parsed.data.connectorKind !== input.connectorKind) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_CONNECTOR_MISMATCH',
      `Proposal connector "${parsed.data.connectorKind}" does not match "${input.connectorKind}".`,
    );
  }

  if (parsed.data.operation !== input.action) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_OPERATION_MISMATCH',
      `Proposal operation "${parsed.data.operation}" does not match "${input.action}".`,
    );
  }

  if (parsed.data.transportMode !== input.transportMode) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_TRANSPORT_MISMATCH',
      `Proposal transportMode "${parsed.data.transportMode}" does not match "${input.transportMode}".`,
    );
  }

  const grant: ConnectorAuthorizationGrant = Object.freeze({
    __brand: 'FlowForgeConnectorAuthorizationGrant' as const,
    approvalId: input.approvalId,
    effectId: input.effectId,
    proposalDigest: computedDigest,
  });

  GRANT_REGISTRY.set(grant, {
    approvalId: input.approvalId,
    effectId: input.effectId,
    decidedByUserId: input.decidedByUserId,
    decidedAtMs: input.decidedAt.getTime(),
    workspaceId: input.workspaceId,
    runId: input.runId,
    nodeId: input.nodeId,
    logicalEffectKey: input.logicalEffectKey,
    transportMode: input.transportMode,
    connectorKind: input.connectorKind,
    action: input.action,
    proposal: structuredClone(parsed.data),
    proposalDigest: computedDigest,
    used: false,
  });

  return grant;
}

export interface ExpectedConnectorAuthorization {
  readonly workspaceId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly logicalEffectKey: string;
  readonly transportMode: ConnectorTransportMode;
  readonly connectorKind: 'github' | 'slack' | 'http';
  readonly action: string;
}

/**
 * Verifies a connector authorization grant against the active execution context and
 * marks it consumed so it cannot be replayed across duplicate connector calls.
 * Returns a deep clone of the frozen, verified `NormalizedActionProposal`.
 */
export function verifyConnectorAuthorizationGrant(
  grant: ConnectorAuthorizationGrant | undefined,
  expected: ExpectedConnectorAuthorization,
): NormalizedActionProposal {
  if (!grant) {
    throw new ExecutionError(
      'PERMANENT',
      'LIVE_WRITE_APPROVAL_REQUIRED',
      'Missing trusted connector authorization grant.',
    );
  }

  const record = GRANT_REGISTRY.get(grant);
  if (!record) {
    throw new ExecutionError(
      'PERMANENT',
      'FORGED_AUTHORIZATION_GRANT',
      'Connector authorization grant did not originate from a trusted persisted approval transaction.',
    );
  }

  if (record.used) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_ALREADY_CONSUMED',
      'Connector authorization grant has already been consumed.',
    );
  }

  if (
    record.workspaceId !== expected.workspaceId ||
    record.runId !== expected.runId ||
    record.nodeId !== expected.nodeId ||
    record.logicalEffectKey !== expected.logicalEffectKey
  ) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_BINDING_MISMATCH',
      'Connector authorization grant does not match the active workspace, run, node, or logical effect.',
    );
  }

  if (
    record.transportMode !== expected.transportMode ||
    record.proposal.transportMode !== expected.transportMode
  ) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_TRANSPORT_MISMATCH',
      `Approved grant transportMode "${record.transportMode}" does not match active transport "${expected.transportMode}".`,
    );
  }

  if (
    record.connectorKind !== expected.connectorKind ||
    record.proposal.connectorKind !== expected.connectorKind
  ) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_CONNECTOR_MISMATCH',
      `Approved grant connector "${record.connectorKind}" does not match "${expected.connectorKind}".`,
    );
  }

  if (record.action !== expected.action || record.proposal.operation !== expected.action) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_OPERATION_MISMATCH',
      `Approved grant operation "${record.action}" does not match "${expected.action}".`,
    );
  }

  const recomputedDigest = computeProposalDigest(record.proposal);
  if (!digestMatches(record.proposalDigest, recomputedDigest)) {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_DIGEST_MISMATCH',
      'Connector authorization grant digest verification failed.',
    );
  }

  record.used = true;
  return structuredClone(record.proposal);
}
