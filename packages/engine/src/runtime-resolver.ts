import {
  TRIGGER_NODE_TYPE_SET,
  type EdgeRunState,
  type NodeRunStatus,
  type WorkflowDefinition,
} from '@flowforge/contracts';
import { ExecutionError } from './retry-policy';

export interface InitialNodeRun {
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: NodeRunStatus;
  readonly dispatchGeneration: number;
}

export interface InitialEdgeRun {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly port: string;
  readonly state: EdgeRunState;
}

export interface InitialRunGraph {
  readonly triggerNodeId: string;
  readonly nodes: InitialNodeRun[];
  readonly edges: InitialEdgeRun[];
}

/**
 * Initializes runtime state for a validated immutable workflow definition.
 * Exactly one trigger node begins in `READY`; all other nodes begin `PENDING`,
 * and every edge begins `UNRESOLVED`.
 */
export function initializeRunGraph(definition: WorkflowDefinition): InitialRunGraph {
  const triggers = definition.nodes.filter((node) => TRIGGER_NODE_TYPE_SET.has(node.type));
  if (triggers.length !== 1) {
    throw new ExecutionError(
      'PERMANENT',
      'INVALID_TRIGGER_COUNT',
      `Executable workflow must contain exactly one trigger node (found ${triggers.length}).`,
    );
  }

  const triggerNodeId = triggers[0]!.id;
  const nodes: InitialNodeRun[] = definition.nodes.map((node) => ({
    nodeId: node.id,
    nodeType: node.type,
    status: node.id === triggerNodeId ? 'READY' : 'PENDING',
    dispatchGeneration: 1,
  }));

  const edges: InitialEdgeRun[] = definition.edges.map((edge) => ({
    fromNodeId: edge.from,
    toNodeId: edge.to,
    port: edge.port,
    state: 'UNRESOLVED',
  }));

  return { triggerNodeId, nodes, edges };
}

export interface RuntimeNodeSnapshot {
  readonly nodeId: string;
  readonly status: NodeRunStatus;
}

export interface RuntimeEdgeSnapshot {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly port: string;
  readonly state: EdgeRunState;
}

export interface EdgeStateUpdate {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly port: string;
  readonly state: Exclude<EdgeRunState, 'UNRESOLVED'>;
}

export interface DownstreamResolutionResult {
  readonly edgeUpdates: EdgeStateUpdate[];
  readonly newlyReadyNodeIds: string[];
  readonly newlySkippedNodeIds: string[];
  readonly newlyCancelledNodeIds: string[];
}

function edgeKey(fromNodeId: string, toNodeId: string, port: string): string {
  return `${fromNodeId}\0${toNodeId}\0${port}`;
}

/**
 * Pure runtime DAG dependency resolver invoked after a node completes with `SUCCEEDED`.
 *
 * Complexity: O(V + E) bounded by reachable downstream edges from `completedNodeId`.
 *
 * Rules:
 * 1. Outgoing edges of `completedNodeId` become `ACTIVE` if their `port` is in `activePorts`,
 *    otherwise `INACTIVE`.
 * 2. A `PENDING` node is evaluated only once ALL of its incoming edges are resolved
 *    (none remain `UNRESOLVED`).
 * 3. If ANY governing `humanApproval` node for `nodeId` is `SKIPPED`, `FAILED`, or `CANCELLED`,
 *    `nodeId` is forcibly marked `SKIPPED` even when other parallel inbound edges are `ACTIVE`,
 *    preventing multi-inbound-path bypasses while allowing downstream joins to complete.
 * 4. If a governing `humanApproval` node for `nodeId` has not yet reached `SUCCEEDED`,
 *    `nodeId` stays `PENDING` (never becomes `READY` prematurely).
 * 5. If ZERO incoming edges are `ACTIVE`, the node becomes `SKIPPED`, all of its outgoing
 *    edges become `INACTIVE`, and propagation continues downstream (BFS).
 * 6. If AT LEAST ONE incoming edge is `ACTIVE`:
 *    - When `runStopActive` is true (cancellation or failure stop), mark `CANCELLED`.
 *    - Otherwise mark `READY` (ready for outbox dispatch).
 * 7. Returns deterministic sorted arrays for repeatable transactions and lock ordering.
 */
export function resolveAfterNodeSuccess(input: {
  readonly nodes: readonly RuntimeNodeSnapshot[];
  readonly edges: readonly RuntimeEdgeSnapshot[];
  readonly completedNodeId: string;
  readonly activePorts: readonly string[];
  readonly runStopActive: boolean;
  readonly approvalTargetByApprovalNode?: ReadonlyMap<string, string>;
}): DownstreamResolutionResult {
  const activePortSet = new Set(input.activePorts);
  const nodeStatus = new Map<string, NodeRunStatus>();
  for (const node of input.nodes) {
    nodeStatus.set(node.nodeId, node.status);
  }

  const approvalTargetMap = input.approvalTargetByApprovalNode;
  const approvalNodesByTarget = new Map<string, string[]>();
  if (approvalTargetMap) {
    for (const [apprId, targetId] of approvalTargetMap.entries()) {
      const existing = approvalNodesByTarget.get(targetId);
      if (existing) {
        existing.push(apprId);
      } else {
        approvalNodesByTarget.set(targetId, [apprId]);
      }
    }
  }

  const incoming = new Map<string, RuntimeEdgeSnapshot[]>();
  const outgoing = new Map<string, RuntimeEdgeSnapshot[]>();
  const edgeState = new Map<string, EdgeRunState>();

  for (const edge of input.edges) {
    const k = edgeKey(edge.fromNodeId, edge.toNodeId, edge.port);
    edgeState.set(k, edge.state);

    const inc = incoming.get(edge.toNodeId);
    if (inc) {
      inc.push(edge);
    } else {
      incoming.set(edge.toNodeId, [edge]);
    }

    const out = outgoing.get(edge.fromNodeId);
    if (out) {
      out.push(edge);
    } else {
      outgoing.set(edge.fromNodeId, [edge]);
    }
  }

  const edgeUpdatesByKey = new Map<string, EdgeStateUpdate>();
  const newlyReadySet = new Set<string>();
  const newlySkippedSet = new Set<string>();
  const newlyCancelledSet = new Set<string>();
  const queue: string[] = [];

  const setEdgeState = (
    edge: RuntimeEdgeSnapshot,
    nextState: Exclude<EdgeRunState, 'UNRESOLVED'>,
  ): void => {
    const k = edgeKey(edge.fromNodeId, edge.toNodeId, edge.port);
    if (edgeState.get(k) === nextState) {
      return;
    }
    edgeState.set(k, nextState);
    edgeUpdatesByKey.set(k, {
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      port: edge.port,
      state: nextState,
    });
  };

  const markNodeSkipped = (nodeId: string): void => {
    nodeStatus.set(nodeId, 'SKIPPED');
    newlySkippedSet.add(nodeId);
    for (const outEdge of outgoing.get(nodeId) ?? []) {
      setEdgeState(outEdge, 'INACTIVE');
      queue.push(outEdge.toNodeId);
    }
    const boundTargetId = approvalTargetMap?.get(nodeId);
    if (boundTargetId && nodeStatus.get(boundTargetId) === 'PENDING') {
      queue.push(boundTargetId);
    }
  };

  // Step 1: resolve direct outgoing edges of the succeeded node.
  for (const edge of outgoing.get(input.completedNodeId) ?? []) {
    const nextState: Exclude<EdgeRunState, 'UNRESOLVED'> = activePortSet.has(edge.port)
      ? 'ACTIVE'
      : 'INACTIVE';
    setEdgeState(edge, nextState);
    queue.push(edge.toNodeId);
  }

  // If completedNodeId itself is already marked SKIPPED with a bound target, propagate immediately.
  if (nodeStatus.get(input.completedNodeId) === 'SKIPPED') {
    const boundTargetId = approvalTargetMap?.get(input.completedNodeId);
    if (boundTargetId && nodeStatus.get(boundTargetId) === 'PENDING') {
      queue.push(boundTargetId);
    }
  }

  // Step 2: BFS downstream propagation for joins, skipped branches, and approval bindings.
  let head = 0;
  while (head < queue.length) {
    const nodeId = queue[head]!;
    head += 1;

    if (nodeStatus.get(nodeId) !== 'PENDING') {
      continue;
    }

    const governingApprovals = approvalNodesByTarget.get(nodeId);
    if (governingApprovals && governingApprovals.length > 0) {
      const hasBlockedApproval = governingApprovals.some((apprId) => {
        const st = nodeStatus.get(apprId);
        return st === 'SKIPPED' || st === 'FAILED' || st === 'CANCELLED';
      });
      if (hasBlockedApproval) {
        markNodeSkipped(nodeId);
        continue;
      }
      const hasUnapprovedGoverning = governingApprovals.some(
        (apprId) => nodeStatus.get(apprId) !== 'SUCCEEDED',
      );
      if (hasUnapprovedGoverning) {
        continue;
      }
    }

    const inboundEdges = incoming.get(nodeId) ?? [];
    if (inboundEdges.length === 0) {
      continue;
    }

    let hasUnresolved = false;
    let hasActive = false;
    for (const edge of inboundEdges) {
      const state =
        edgeState.get(edgeKey(edge.fromNodeId, edge.toNodeId, edge.port)) ?? 'UNRESOLVED';
      if (state === 'UNRESOLVED') {
        hasUnresolved = true;
        break;
      }
      if (state === 'ACTIVE') {
        hasActive = true;
      }
    }

    if (hasUnresolved) {
      continue;
    }

    if (!hasActive) {
      markNodeSkipped(nodeId);
    } else if (input.runStopActive) {
      nodeStatus.set(nodeId, 'CANCELLED');
      newlyCancelledSet.add(nodeId);
    } else {
      nodeStatus.set(nodeId, 'READY');
      newlyReadySet.add(nodeId);
    }
  }

  const edgeUpdates = Array.from(edgeUpdatesByKey.values()).sort((a, b) =>
    edgeKey(a.fromNodeId, a.toNodeId, a.port).localeCompare(
      edgeKey(b.fromNodeId, b.toNodeId, b.port),
    ),
  );

  return {
    edgeUpdates,
    newlyReadyNodeIds: Array.from(newlyReadySet).sort(),
    newlySkippedNodeIds: Array.from(newlySkippedSet).sort(),
    newlyCancelledNodeIds: Array.from(newlyCancelledSet).sort(),
  };
}

/**
 * Returns nodes that must be cancelled when a permanent failure stops scheduling new work.
 * Already-`RUNNING` sibling nodes continue draining cooperatively.
 */
export function planFailureStop(nodes: readonly RuntimeNodeSnapshot[]): string[] {
  return nodes
    .filter(
      (node) =>
        node.status === 'PENDING' ||
        node.status === 'READY' ||
        node.status === 'RETRY_WAIT' ||
        node.status === 'WAITING_APPROVAL',
    )
    .map((node) => node.nodeId)
    .sort();
}

export interface CancellationPlan {
  readonly nodeIdsToCancel: string[];
  readonly hasInFlightRunningNodes: boolean;
}

export function planCooperativeCancellation(
  nodes: readonly RuntimeNodeSnapshot[],
): CancellationPlan {
  const nodeIdsToCancel: string[] = [];
  let hasInFlightRunningNodes = false;

  for (const node of nodes) {
    if (node.status === 'RUNNING') {
      hasInFlightRunningNodes = true;
    } else if (
      node.status === 'PENDING' ||
      node.status === 'READY' ||
      node.status === 'RETRY_WAIT' ||
      node.status === 'WAITING_APPROVAL'
    ) {
      nodeIdsToCancel.push(node.nodeId);
    }
  }

  nodeIdsToCancel.sort();
  return { nodeIdsToCancel, hasInFlightRunningNodes };
}

/**
 * Resolves downstream edges and join nodes when a `humanApproval` node is rejected
 * with `rejectionBehavior: 'skip_target'`. Marks outgoing edges `INACTIVE`, forces
 * the bound `targetActionNodeId` to `SKIPPED` (even if other inbound paths are `ACTIVE`),
 * and propagates `SKIPPED` downstream cleanly without deadlocking parallel joins.
 */
export function resolveAfterApprovalSkipped(input: {
  readonly nodes: readonly RuntimeNodeSnapshot[];
  readonly edges: readonly RuntimeEdgeSnapshot[];
  readonly approvalNodeId: string;
  readonly runStopActive: boolean;
  readonly approvalTargetByApprovalNode?: ReadonlyMap<string, string>;
}): DownstreamResolutionResult {
  const nodesWithSkippedApproval = input.nodes.map((node) =>
    node.nodeId === input.approvalNodeId ? { ...node, status: 'SKIPPED' as const } : node,
  );
  return resolveAfterNodeSuccess({
    nodes: nodesWithSkippedApproval,
    edges: input.edges,
    completedNodeId: input.approvalNodeId,
    activePorts: [],
    runStopActive: input.runStopActive,
    approvalTargetByApprovalNode: input.approvalTargetByApprovalNode,
  });
}
