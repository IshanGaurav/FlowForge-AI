import { createHash } from 'node:crypto';
import {
  NormalizedActionProposalSchema,
  type ApprovalStatus,
  type NormalizedActionProposal,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@flowforge/contracts';
import { canonicalizeJson } from './canonical-json';
import type { DataReferenceContext } from './data-path';
import { interpolateSafeTemplate } from './executors';
import { ExecutionError } from './retry-policy';

export class InvalidApprovalTransitionError extends Error {
  readonly from: ApprovalStatus;
  readonly to: ApprovalStatus;

  constructor(from: ApprovalStatus, to: ApprovalStatus) {
    super(`Illegal approval state transition: ${from} -> ${to}`);
    this.name = 'InvalidApprovalTransitionError';
    this.from = from;
    this.to = to;
  }
}

export const TERMINAL_APPROVAL_STATUSES: ReadonlySet<ApprovalStatus> = new Set([
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
  'INVALIDATED',
]);

/**
 * Explicit legal approval state transitions.
 * - `PENDING` may transition to `APPROVED`, `REJECTED`, `EXPIRED`, `CANCELLED`, or `INVALIDATED`.
 * - `APPROVED` may ONLY transition to `INVALIDATED` (preserving original decision fields immutably).
 * - `REJECTED`, `EXPIRED`, `CANCELLED`, and `INVALIDATED` are terminal.
 */
export const APPROVAL_TRANSITIONS: Readonly<Record<ApprovalStatus, ReadonlySet<ApprovalStatus>>> = {
  PENDING: new Set<ApprovalStatus>(['APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED']),
  APPROVED: new Set<ApprovalStatus>(['INVALIDATED']),
  REJECTED: new Set<ApprovalStatus>(),
  EXPIRED: new Set<ApprovalStatus>(),
  CANCELLED: new Set<ApprovalStatus>(),
  INVALIDATED: new Set<ApprovalStatus>(),
};

export function isTerminalApprovalStatus(status: ApprovalStatus): boolean {
  return TERMINAL_APPROVAL_STATUSES.has(status);
}

export function canTransitionApproval(from: ApprovalStatus, to: ApprovalStatus): boolean {
  return APPROVAL_TRANSITIONS[from].has(to);
}

export function assertApprovalTransition(from: ApprovalStatus, to: ApprovalStatus): void {
  if (!canTransitionApproval(from, to)) {
    throw new InvalidApprovalTransitionError(from, to);
  }
}

export function isSideEffectingWorkflowNode(node: Pick<WorkflowNode, 'type' | 'config'>): boolean {
  if (node.type === 'githubAction' || node.type === 'slackNotify') {
    return true;
  }
  if (node.type === 'httpRequest') {
    const cfg = (node.config ?? {}) as Record<string, unknown>;
    const method = typeof cfg.method === 'string' ? cfg.method.toUpperCase() : 'GET';
    return method !== 'GET' && method !== 'HEAD';
  }
  return false;
}

export function findHumanApprovalNodesTargetingAction(
  definition: WorkflowDefinition,
  actionNodeId: string,
): WorkflowNode[] {
  return definition.nodes.filter((node) => {
    if (node.type !== 'humanApproval') return false;
    const cfg = (node.config ?? {}) as Record<string, unknown>;
    return cfg.targetActionNodeId === actionNodeId;
  });
}

/**
 * Builds a deterministic map of `humanApprovalNodeId -> targetActionNodeId`
 * for runtime DAG safety enforcement (ensuring skipped/rejected/failed approvals
 * forcibly skip their bound action even when other inbound paths are `ACTIVE`).
 */
export function buildApprovalTargetMap(
  definition: WorkflowDefinition | null | undefined,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!definition || !Array.isArray(definition.nodes)) {
    return map;
  }
  for (const node of definition.nodes) {
    if (node.type !== 'humanApproval') continue;
    const cfg = (node.config ?? {}) as Record<string, unknown>;
    if (typeof cfg.targetActionNodeId === 'string' && cfg.targetActionNodeId.trim().length > 0) {
      map.set(node.id, cfg.targetActionNodeId.trim());
    }
  }
  return map;
}

const FORBIDDEN_PROPOSAL_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-goog-api-key',
  'x-hub-signature',
  'x-hub-signature-256',
]);

// Runtime-assembled patterns so no provider-shaped static tokens live in source code.
const PROPOSAL_SECRET_PATTERNS: readonly RegExp[] = [
  new RegExp('AI' + 'za[0-9A-Za-z_-]{20,}'),
  new RegExp('gsk' + '_[0-9A-Za-z]{20,}'),
  new RegExp('gh' + 'p_[0-9A-Za-z]{20,}'),
  new RegExp('github' + '_pat_[0-9A-Za-z_]{20,}'),
  new RegExp('xo' + 'x[baprs]-[0-9A-Za-z-]{10,}'),
  new RegExp('sk' + '-[0-9A-Za-z_-]{20,}'),
  new RegExp('wh' + 'sec_[0-9A-Za-z_-]{16,}'),
  /Bearer\s+[A-Za-z0-9._\-+/=]{20,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/,
];

const SENSITIVE_BODY_KEY_PATTERN =
  /(password|passwd|secret|apikey|api_key|authorization|sessiontoken|privatekey|ciphertext)/i;

/**
 * Blocks proposals containing recognizable secrets or sensitive auth fields rather
 * than silently redacting security-relevant action content shown to reviewers.
 */
export function assertProposalContainsNoSecrets(value: unknown, path = 'proposal'): void {
  if (typeof value === 'string') {
    for (const pattern of PROPOSAL_SECRET_PATTERNS) {
      if (pattern.test(value)) {
        throw new ExecutionError(
          'PERMANENT',
          'PROPOSAL_CONTAINS_SENSITIVE_DATA',
          `Approval proposal field "${path}" appears to contain a secret or credential and cannot be presented or authorized.`,
        );
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertProposalContainsNoSecrets(value[i], `${path}[${i}]`);
    }
    return;
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_BODY_KEY_PATTERN.test(key)) {
        throw new ExecutionError(
          'PERMANENT',
          'PROPOSAL_CONTAINS_SENSITIVE_DATA',
          `Approval proposal contains forbidden sensitive key "${key}" at "${path}".`,
        );
      }
      assertProposalContainsNoSecrets(nested, `${path}.${key}`);
    }
  }
}

export function neutralizeSlackBroadcastMentions(text: string): string {
  return text
    .replace(/<!(channel|here|everyone)(\|[^>]*)?>/gi, '[$1 disabled]')
    .replace(/@(channel|here|everyone)\b/gi, '@ $1');
}

function normalizeHttpUrlForProposal(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ExecutionError('PERMANENT', 'INVALID_URL', 'Target HTTP URL is invalid.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ExecutionError(
      'PERMANENT',
      'INVALID_URL_SCHEME',
      'Only HTTP/HTTPS destinations are permitted in approval proposals.',
    );
  }
  if (parsed.username || parsed.password) {
    throw new ExecutionError(
      'PERMANENT',
      'PROPOSAL_CONTAINS_SENSITIVE_DATA',
      'Embedded credentials in HTTP URLs are forbidden in approval proposals.',
    );
  }
  parsed.hash = '';
  return parsed.toString();
}

function normalizeSafeHeadersForProposal(
  rawHeaders: Record<string, unknown> | undefined,
): Record<string, string> {
  if (!rawHeaders) {
    return {};
  }
  const normalized: Record<string, string> = {};
  const sortedKeys = Object.keys(rawHeaders).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  );
  for (const key of sortedKeys) {
    const trimmedKey = key.trim().toLowerCase();
    if (!trimmedKey) continue;
    if (FORBIDDEN_PROPOSAL_HEADER_KEYS.has(trimmedKey)) {
      throw new ExecutionError(
        'PERMANENT',
        'PROPOSAL_CONTAINS_SENSITIVE_DATA',
        `Header "${key}" is forbidden in approval proposals. Use a workspace credential reference instead.`,
      );
    }
    const val = rawHeaders[key];
    if (typeof val === 'string') {
      normalized[trimmedKey] = val.trim();
    }
  }
  return normalized;
}

export function computeProposalDigest(proposal: NormalizedActionProposal): string {
  const canonical = canonicalizeJson(proposal);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface BuildProposalInput {
  readonly workspaceId: string;
  readonly runId: string;
  readonly workflowVersionId: string;
  readonly targetActionNodeRunId: string;
  readonly targetNode: WorkflowNode;
  readonly transportMode: 'fixture' | 'live';
  readonly credentialId: string | null;
  readonly credentialVersion: number | null;
  readonly refContext: DataReferenceContext;
}

export interface BuiltProposalResult {
  readonly proposal: NormalizedActionProposal;
  readonly digest: string;
  readonly connectorKind: 'github' | 'slack' | 'http';
  readonly operation: string;
  readonly destination: string;
}

/**
 * Resolves and freezes the exact effective action payload BEFORE presenting an
 * approval request to a human reviewer. Post-approval template re-evaluation is forbidden.
 */
export function buildNormalizedActionProposal(input: BuildProposalInput): BuiltProposalResult {
  const cfg = (input.targetNode.config ?? {}) as Record<string, unknown>;
  const common = {
    schemaVersion: 1 as const,
    workspaceId: input.workspaceId,
    runId: input.runId,
    workflowVersionId: input.workflowVersionId,
    targetActionNodeRunId: input.targetActionNodeRunId,
    targetActionNodeId: input.targetNode.id,
    transportMode: input.transportMode,
    credentialId: input.credentialId,
    credentialVersion: input.credentialVersion,
  };

  let rawProposal: NormalizedActionProposal;

  if (input.targetNode.type === 'githubAction') {
    const owner = String(cfg.owner ?? '').trim();
    const repo = String(cfg.repo ?? '').trim();
    const operation = String(cfg.operation ?? 'addComment');
    const issueNumber = typeof cfg.issueNumber === 'number' ? cfg.issueNumber : 1;
    const destination = `github:${owner}/${repo}#${issueNumber}`;

    if (operation === 'addComment') {
      const resolvedComment = interpolateSafeTemplate(
        String(cfg.commentBody ?? ''),
        input.refContext,
        3800,
      ).trim();
      if (!resolvedComment) {
        throw new ExecutionError(
          'PERMANENT',
          'INVALID_PROPOSAL',
          'Resolved GitHub commentBody cannot be empty.',
        );
      }
      rawProposal = {
        ...common,
        connectorKind: 'github',
        operation: 'github:addComment',
        destination,
        owner,
        repo,
        issueNumber,
        commentBody: resolvedComment,
      };
    } else if (operation === 'addLabels') {
      const labelsRaw = Array.isArray(cfg.labels) ? cfg.labels : [];
      const labels = Array.from(
        new Set(
          labelsRaw
            .filter((l): l is string => typeof l === 'string')
            .map((l) => l.trim())
            .filter((l) => l.length > 0),
        ),
      ).sort();
      if (labels.length === 0) {
        throw new ExecutionError(
          'PERMANENT',
          'INVALID_PROPOSAL',
          'GitHub addLabels proposal requires at least one label.',
        );
      }
      rawProposal = {
        ...common,
        connectorKind: 'github',
        operation: 'github:addLabels',
        destination,
        owner,
        repo,
        issueNumber,
        labels,
      };
    } else {
      throw new ExecutionError(
        'PERMANENT',
        'UNSUPPORTED_OPERATION',
        `Unsupported GitHub approval operation "${operation}".`,
      );
    }
  } else if (input.targetNode.type === 'slackNotify') {
    const channel = String(cfg.channel ?? '').trim();
    const rendered = neutralizeSlackBroadcastMentions(
      interpolateSafeTemplate(String(cfg.messageTemplate ?? ''), input.refContext, 2000),
    ).trim();
    if (!channel || !rendered) {
      throw new ExecutionError(
        'PERMANENT',
        'INVALID_PROPOSAL',
        'Slack notification proposal requires non-empty channel and resolved text.',
      );
    }
    rawProposal = {
      ...common,
      connectorKind: 'slack',
      operation: 'slack:notify',
      destination: `slack:${channel}`,
      channel,
      text: rendered,
    };
  } else if (input.targetNode.type === 'httpRequest') {
    const method = String(cfg.method ?? 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') {
      throw new ExecutionError(
        'PERMANENT',
        'APPROVAL_TARGET_NOT_MUTATION',
        `HTTP method "${method}" is not a side-effecting mutation requiring exact-action approval.`,
      );
    }
    const normalizedUrl = normalizeHttpUrlForProposal(String(cfg.url ?? ''));
    const headers = normalizeSafeHeadersForProposal(
      cfg.headers as Record<string, unknown> | undefined,
    );
    const body =
      cfg.body !== undefined &&
      cfg.body !== null &&
      typeof cfg.body === 'object' &&
      !Array.isArray(cfg.body)
        ? (cfg.body as Record<string, unknown>)
        : null;
    const op = `http:${method}` as 'http:POST' | 'http:PUT' | 'http:PATCH' | 'http:DELETE';
    rawProposal = {
      ...common,
      connectorKind: 'http',
      operation: op,
      method,
      destination: `${method} ${normalizedUrl}`,
      url: normalizedUrl,
      headers,
      body,
    } as NormalizedActionProposal;
  } else {
    throw new ExecutionError(
      'PERMANENT',
      'APPROVAL_TARGET_NOT_MUTATION',
      `Node type "${input.targetNode.type}" does not support exact-action approval proposals.`,
    );
  }

  // Strictly validate proposal schema and block sensitive data before hashing.
  const validated = NormalizedActionProposalSchema.safeParse(rawProposal);
  if (!validated.success) {
    throw new ExecutionError(
      'PERMANENT',
      'INVALID_PROPOSAL',
      `Normalized proposal failed validation: ${validated.error.issues[0]?.message ?? 'invalid fields'}.`,
    );
  }

  assertProposalContainsNoSecrets(validated.data);

  const digest = computeProposalDigest(validated.data);
  return {
    proposal: validated.data,
    digest,
    connectorKind: validated.data.connectorKind,
    operation: validated.data.operation,
    destination: validated.data.destination,
  };
}

/**
 * Verifies that a target action node's immutable configuration fields still match
 * the exact normalized proposal that was approved.
 */
export function verifyProposalMatchesNodeConfig(
  proposal: NormalizedActionProposal,
  targetNode: WorkflowNode,
): boolean {
  const cfg = (targetNode.config ?? {}) as Record<string, unknown>;
  const nodeCredRef =
    typeof cfg.credentialRef === 'string' && cfg.credentialRef.trim().length > 0
      ? cfg.credentialRef.trim()
      : null;

  if (proposal.targetActionNodeId !== targetNode.id) {
    return false;
  }
  if (proposal.credentialId !== nodeCredRef) {
    return false;
  }

  if (proposal.connectorKind === 'github') {
    if (targetNode.type !== 'githubAction') return false;
    const owner = String(cfg.owner ?? '').trim();
    const repo = String(cfg.repo ?? '').trim();
    const op = `github:${String(cfg.operation ?? 'addComment')}`;
    const issueNumber = typeof cfg.issueNumber === 'number' ? cfg.issueNumber : 1;
    return (
      proposal.operation === op &&
      proposal.owner === owner &&
      proposal.repo === repo &&
      proposal.issueNumber === issueNumber
    );
  }

  if (proposal.connectorKind === 'slack') {
    if (targetNode.type !== 'slackNotify') return false;
    return proposal.channel === String(cfg.channel ?? '').trim();
  }

  if (proposal.connectorKind === 'http') {
    if (targetNode.type !== 'httpRequest') return false;
    const method = String(cfg.method ?? 'GET').toUpperCase();
    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeHttpUrlForProposal(String(cfg.url ?? ''));
    } catch {
      return false;
    }
    return proposal.method === method && proposal.url === normalizedUrl;
  }

  return false;
}
