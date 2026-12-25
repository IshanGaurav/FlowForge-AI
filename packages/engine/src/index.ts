import type { NodeId, NodeType, WorkflowRunId, WorkspaceId } from '@flowforge/contracts';

export const ENGINE_PACKAGE_STATUS = 'planned-phase-3' as const;

export interface ExecutionContext {
  readonly workspaceId: WorkspaceId;
  readonly runId: WorkflowRunId;
  readonly nodeId: NodeId;
  readonly attemptNo: number;
  readonly fenceToken: bigint;
  readonly signal: AbortSignal;
}

export interface NodeResult {
  readonly output: Record<string, unknown>;
  readonly activePorts?: readonly string[];
}

export interface NodeExecutor {
  readonly kind: NodeType;
  execute(ctx: ExecutionContext, config: unknown): Promise<NodeResult>;
}

export interface GraphValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly nodeId?: NodeId;
}

export interface GraphValidationResult {
  readonly valid: boolean;
  readonly issues: readonly GraphValidationIssue[];
}

export interface GraphValidator {
  validate(definition: unknown): GraphValidationResult;
}

export interface RunTransaction {
  readonly id: string;
}

export interface RunRepository {
  transaction<T>(fn: (tx: RunTransaction) => Promise<T>): Promise<T>;
}
