import type { NodeId, NodeType, WorkflowRunId, WorkspaceId } from '@flowforge/contracts';

export const ENGINE_PACKAGE_STATUS = 'phase-3-graph-validation' as const;

export * from './canonical-json';
export * from './validate-workflow-graph';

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

export interface RunTransaction {
  readonly id: string;
}

export interface RunRepository {
  transaction<T>(fn: (tx: RunTransaction) => Promise<T>): Promise<T>;
}
