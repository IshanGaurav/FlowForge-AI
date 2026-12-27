import type { NodeRunStatus, WorkflowRunStatus } from '@flowforge/contracts';

export class InvalidStateTransitionError extends Error {
  readonly entity: 'workflow_run' | 'node_run';
  readonly from: string;
  readonly to: string;

  constructor(entity: 'workflow_run' | 'node_run', from: string, to: string) {
    super(`Illegal ${entity} state transition: ${from} -> ${to}`);
    this.name = 'InvalidStateTransitionError';
    this.entity = entity;
    this.from = from;
    this.to = to;
  }
}

export const TERMINAL_WORKFLOW_RUN_STATUSES: ReadonlySet<WorkflowRunStatus> = new Set([
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'NEEDS_REVIEW',
]);

export const TERMINAL_NODE_RUN_STATUSES: ReadonlySet<NodeRunStatus> = new Set([
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
  'NEEDS_REVIEW',
]);

export const ACTIVE_NON_TERMINAL_NODE_STATUSES: ReadonlySet<NodeRunStatus> = new Set([
  'PENDING',
  'READY',
  'RUNNING',
  'RETRY_WAIT',
  'WAITING_APPROVAL',
]);

/**
 * Explicit legal workflow run state transitions.
 * Terminal states (`SUCCEEDED`, `FAILED`, `CANCELLED`, `NEEDS_REVIEW`) have no outgoing edges
 * so terminal history cannot be silently overwritten.
 *
 * `WAITING_APPROVAL` and `NEEDS_REVIEW` are reserved for future approval/effect-reconciliation phases.
 */
export const WORKFLOW_RUN_TRANSITIONS: Readonly<
  Record<WorkflowRunStatus, ReadonlySet<WorkflowRunStatus>>
> = {
  QUEUED: new Set<WorkflowRunStatus>(['RUNNING', 'CANCEL_REQUESTED', 'CANCELLED', 'FAILED']),
  RUNNING: new Set<WorkflowRunStatus>([
    'WAITING_APPROVAL',
    'CANCEL_REQUESTED',
    'SUCCEEDED',
    'FAILED',
    'CANCELLED',
    'NEEDS_REVIEW',
  ]),
  WAITING_APPROVAL: new Set<WorkflowRunStatus>([
    'RUNNING',
    'CANCEL_REQUESTED',
    'CANCELLED',
    'FAILED',
    'NEEDS_REVIEW',
  ]),
  CANCEL_REQUESTED: new Set<WorkflowRunStatus>(['CANCELLED', 'FAILED', 'NEEDS_REVIEW']),
  SUCCEEDED: new Set<WorkflowRunStatus>(),
  FAILED: new Set<WorkflowRunStatus>(),
  CANCELLED: new Set<WorkflowRunStatus>(),
  NEEDS_REVIEW: new Set<WorkflowRunStatus>(),
};

/**
 * Explicit legal node execution state transitions.
 * Terminal states (`SUCCEEDED`, `FAILED`, `SKIPPED`, `CANCELLED`, `NEEDS_REVIEW`) cannot
 * transition to any other state.
 */
export const NODE_RUN_TRANSITIONS: Readonly<Record<NodeRunStatus, ReadonlySet<NodeRunStatus>>> = {
  PENDING: new Set<NodeRunStatus>(['READY', 'SKIPPED', 'CANCELLED']),
  READY: new Set<NodeRunStatus>(['RUNNING', 'RETRY_WAIT', 'SKIPPED', 'CANCELLED', 'FAILED']),
  RUNNING: new Set<NodeRunStatus>([
    'SUCCEEDED',
    'FAILED',
    'RETRY_WAIT',
    'READY',
    'WAITING_APPROVAL',
    'CANCELLED',
    'NEEDS_REVIEW',
  ]),
  RETRY_WAIT: new Set<NodeRunStatus>(['READY', 'CANCELLED', 'FAILED']),
  WAITING_APPROVAL: new Set<NodeRunStatus>([
    'SUCCEEDED',
    'FAILED',
    'SKIPPED',
    'CANCELLED',
    'NEEDS_REVIEW',
  ]),
  SUCCEEDED: new Set<NodeRunStatus>(),
  FAILED: new Set<NodeRunStatus>(),
  SKIPPED: new Set<NodeRunStatus>(),
  CANCELLED: new Set<NodeRunStatus>(),
  NEEDS_REVIEW: new Set<NodeRunStatus>(),
};

export function isTerminalWorkflowRunStatus(status: WorkflowRunStatus): boolean {
  return TERMINAL_WORKFLOW_RUN_STATUSES.has(status);
}

export function isTerminalNodeRunStatus(status: NodeRunStatus): boolean {
  return TERMINAL_NODE_RUN_STATUSES.has(status);
}

export function canTransitionWorkflowRun(from: WorkflowRunStatus, to: WorkflowRunStatus): boolean {
  return WORKFLOW_RUN_TRANSITIONS[from].has(to);
}

export function assertWorkflowRunTransition(from: WorkflowRunStatus, to: WorkflowRunStatus): void {
  if (!canTransitionWorkflowRun(from, to)) {
    throw new InvalidStateTransitionError('workflow_run', from, to);
  }
}

export function canTransitionNodeRun(from: NodeRunStatus, to: NodeRunStatus): boolean {
  return NODE_RUN_TRANSITIONS[from].has(to);
}

export function assertNodeRunTransition(from: NodeRunStatus, to: NodeRunStatus): void {
  if (!canTransitionNodeRun(from, to)) {
    throw new InvalidStateTransitionError('node_run', from, to);
  }
}

export interface EvaluateWorkflowRunFinalStatusInput {
  readonly currentRunStatus: WorkflowRunStatus;
  readonly stopReason: string | null;
  readonly nodeStatuses: readonly NodeRunStatus[];
}

/**
 * Computes whether a workflow run is ready to transition to a terminal state.
 *
 * Precedence invariants:
 * 1. If the run is already terminal, return `null` (never overwrite terminal state).
 * 2. If ANY node is still `RUNNING`, return `null` (in-flight siblings must drain first).
 * 3. If cancellation was requested (`CANCEL_REQUESTED` or `stopReason === 'USER_CANCELLED'`),
 *    finalize as `CANCELLED` once zero `RUNNING` nodes remain.
 * 4. If failure was recorded (`stopReason === 'NODE_FAILED'`, `'LEASE_BUDGET_EXHAUSTED'`, or any
 *    node is `FAILED`), finalize as `FAILED` once zero `RUNNING` nodes remain.
 * 5. If any node is still `PENDING`, `READY`, `RETRY_WAIT`, or `WAITING_APPROVAL`, return `null`.
 * 6. If every node is `SUCCEEDED` or `SKIPPED` and at least one `SUCCEEDED`, return `SUCCEEDED`.
 * 7. Otherwise return `FAILED` (defensive invariant: never report success on incomplete work).
 */
export function evaluateWorkflowRunFinalStatus(
  input: EvaluateWorkflowRunFinalStatusInput,
): WorkflowRunStatus | null {
  if (isTerminalWorkflowRunStatus(input.currentRunStatus)) {
    return null;
  }

  let hasRunning = false;
  let hasFailed = false;
  let hasNeedsReview = false;
  let hasIncomplete = false;
  let succeededCount = 0;

  for (const status of input.nodeStatuses) {
    if (status === 'RUNNING') {
      hasRunning = true;
    } else if (status === 'NEEDS_REVIEW') {
      hasNeedsReview = true;
    } else if (status === 'FAILED') {
      hasFailed = true;
    } else if (status === 'SUCCEEDED') {
      succeededCount += 1;
    } else if (
      status === 'PENDING' ||
      status === 'READY' ||
      status === 'RETRY_WAIT' ||
      status === 'WAITING_APPROVAL'
    ) {
      hasIncomplete = true;
    }
  }

  // Must wait for in-flight siblings before finalizing the workflow run.
  if (hasRunning) {
    return null;
  }

  // Unresolved external effects must NEVER be masked as CANCELLED or SUCCEEDED.
  if (hasNeedsReview || input.stopReason === 'EFFECT_NEEDS_REVIEW') {
    return 'NEEDS_REVIEW';
  }

  if (input.currentRunStatus === 'CANCEL_REQUESTED' || input.stopReason === 'USER_CANCELLED') {
    return 'CANCELLED';
  }

  if (
    hasFailed ||
    input.stopReason === 'NODE_FAILED' ||
    input.stopReason === 'LEASE_BUDGET_EXHAUSTED' ||
    input.stopReason === 'APPROVAL_REJECTED' ||
    input.stopReason === 'APPROVAL_EXPIRED'
  ) {
    return 'FAILED';
  }

  if (hasIncomplete) {
    return null;
  }

  if (succeededCount > 0 && input.nodeStatuses.every((s) => s === 'SUCCEEDED' || s === 'SKIPPED')) {
    return 'SUCCEEDED';
  }

  return 'FAILED';
}

/**
 * Evaluates non-terminal run transitions between `RUNNING` and `WAITING_APPROVAL`.
 *
 * Invariant: A workflow run enters `WAITING_APPROVAL` ONLY when zero `READY`, `RUNNING`,
 * or `RETRY_WAIT` nodes remain and at least one node is `WAITING_APPROVAL`.
 * Independent parallel branches therefore continue progressing before the run pauses.
 */
export function evaluateWorkflowRunNonTerminalStatus(input: {
  readonly currentRunStatus: WorkflowRunStatus;
  readonly stopReason: string | null;
  readonly nodeStatuses: readonly NodeRunStatus[];
}): 'WAITING_APPROVAL' | 'RUNNING' | null {
  if (input.stopReason !== null || isTerminalWorkflowRunStatus(input.currentRunStatus)) {
    return null;
  }
  if (input.currentRunStatus === 'CANCEL_REQUESTED') {
    return null;
  }

  let hasActiveWork = false;
  let hasWaitingApproval = false;
  for (const status of input.nodeStatuses) {
    if (status === 'READY' || status === 'RUNNING' || status === 'RETRY_WAIT') {
      hasActiveWork = true;
    } else if (status === 'WAITING_APPROVAL') {
      hasWaitingApproval = true;
    }
  }

  if (input.currentRunStatus === 'RUNNING' && hasWaitingApproval && !hasActiveWork) {
    return 'WAITING_APPROVAL';
  }
  if (input.currentRunStatus === 'WAITING_APPROVAL' && hasActiveWork) {
    return 'RUNNING';
  }
  return null;
}
