import {
  NODE_REGISTRY_SPEC,
  TRIGGER_NODE_TYPE_SET,
  WORKFLOW_MAX_DEFINITION_BYTES,
  WORKFLOW_MAX_EDGES,
  WORKFLOW_MAX_NODES,
  WorkflowDefinitionSchema,
  type GraphValidationError,
  type GraphValidationSummary,
  type WorkflowNode,
} from '@flowforge/contracts';

import { isSideEffectingWorkflowNode } from './approvals';

const UNSAFE_EXPRESSION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DISALLOWED_CODE_PATTERN = /\b(?:eval|new\s+Function|require\s*\(|child_process)\b/i;

function scanForUnsafeConfig(
  value: unknown,
  path: string,
  errors: GraphValidationError[],
  nodeId: string,
): void {
  if (typeof value === 'string') {
    if (DISALLOWED_CODE_PATTERN.test(value)) {
      errors.push({
        code: 'DISALLOWED_CODE_EXPRESSION',
        category: 'config',
        nodeId,
        message: `Node "${nodeId}" config field "${path}" contains disallowed executable code syntax.`,
      });
    }
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForUnsafeConfig(item, `${path}[${index}]`, errors, nodeId));
    return;
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (UNSAFE_EXPRESSION_KEYS.has(key)) {
        errors.push({
          code: 'UNSAFE_CONFIG_KEY',
          category: 'config',
          nodeId,
          message: `Node "${nodeId}" config contains forbidden key "${key}".`,
        });
        continue;
      }
      scanForUnsafeConfig(nested, path ? `${path}.${key}` : key, errors, nodeId);
    }
  }
}

export interface ValidateWorkflowGraphOptions {
  maxNodes?: number;
  maxEdges?: number;
  maxBytes?: number;
}

/**
 * Pure DAG validator implementing Kahn's topological sort in O(V + E) time and space
 * (index-pointer queue, no Array.shift()) plus O(V + E) BFS reachability analysis.
 *
 * Clearly distinguishes structural validity, node config validity, and execution capability
 * (`executableInCurrentPhase` is always `false` in Phase 3).
 */
export function validateWorkflowGraph(
  rawDefinition: unknown,
  options: ValidateWorkflowGraphOptions = {},
): GraphValidationSummary {
  const maxNodes = options.maxNodes ?? WORKFLOW_MAX_NODES;
  const maxEdges = options.maxEdges ?? WORKFLOW_MAX_EDGES;
  const maxBytes = options.maxBytes ?? WORKFLOW_MAX_DEFINITION_BYTES;
  const errors: GraphValidationError[] = [];

  let serializedBytes = 0;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(rawDefinition ?? null), 'utf8');
  } catch {
    errors.push({
      code: 'DEFINITION_NOT_SERIALIZABLE',
      category: 'structure',
      message: 'Workflow definition cannot be serialized as JSON.',
    });
    return {
      valid: false,
      structureValid: false,
      configValid: false,
      executableInCurrentPhase: false,
      unsupportedExecutionNodeTypes: [],
      nodeCount: 0,
      edgeCount: 0,
      topologicalOrder: [],
      errors,
    };
  }

  if (serializedBytes > maxBytes) {
    errors.push({
      code: 'DEFINITION_TOO_LARGE',
      category: 'limit',
      message: `Workflow definition size (${serializedBytes} bytes) exceeds limit of ${maxBytes} bytes.`,
    });
    return {
      valid: false,
      structureValid: false,
      configValid: false,
      executableInCurrentPhase: false,
      unsupportedExecutionNodeTypes: [],
      nodeCount: 0,
      edgeCount: 0,
      topologicalOrder: [],
      errors,
    };
  }

  const parsed = WorkflowDefinitionSchema.safeParse(rawDefinition);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.join('.') || 'definition';
      errors.push({
        code: 'INVALID_SCHEMA',
        category: issue.path[0] === 'nodes' || issue.path[0] === 'edges' ? 'structure' : 'config',
        message: `${path}: ${issue.message}`,
      });
    }
    return {
      valid: false,
      structureValid: false,
      configValid: false,
      executableInCurrentPhase: false,
      unsupportedExecutionNodeTypes: [],
      nodeCount: 0,
      edgeCount: 0,
      topologicalOrder: [],
      errors,
    };
  }

  const { nodes, edges } = parsed.data;

  if (nodes.length === 0) {
    errors.push({
      code: 'EMPTY_GRAPH',
      category: 'structure',
      message: 'Workflow must contain at least one node.',
    });
  }

  if (nodes.length > maxNodes) {
    errors.push({
      code: 'TOO_MANY_NODES',
      category: 'limit',
      message: `Workflow has ${nodes.length} nodes, exceeding limit of ${maxNodes}.`,
    });
  }

  if (edges.length > maxEdges) {
    errors.push({
      code: 'TOO_MANY_EDGES',
      category: 'limit',
      message: `Workflow has ${edges.length} edges, exceeding limit of ${maxEdges}.`,
    });
  }

  const nodeMap = new Map<string, WorkflowNode>();
  const triggers: WorkflowNode[] = [];

  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      errors.push({
        code: 'DUPLICATE_NODE_ID',
        category: 'structure',
        nodeId: node.id,
        message: `Duplicate node ID "${node.id}". Node IDs must be unique.`,
      });
      continue;
    }

    nodeMap.set(node.id, node);

    const spec = NODE_REGISTRY_SPEC[node.type];
    if (TRIGGER_NODE_TYPE_SET.has(node.type)) {
      triggers.push(node);
    }

    scanForUnsafeConfig(node.config, 'config', errors, node.id);

    const configResult = spec.configSchema.safeParse(node.config);
    if (!configResult.success) {
      for (const issue of configResult.error.issues) {
        const field = issue.path.length > 0 ? issue.path.join('.') : 'config';
        errors.push({
          code: 'INVALID_NODE_CONFIG',
          category: 'config',
          nodeId: node.id,
          message: `Node "${node.id}" (${node.type}) invalid config field "${field}": ${issue.message}`,
        });
      }
    }
  }

  if (nodes.length > 0 && triggers.length === 0) {
    errors.push({
      code: 'MISSING_TRIGGER',
      category: 'structure',
      message: 'Publishable workflow must contain exactly one trigger node (found 0).',
    });
  } else if (triggers.length > 1) {
    errors.push({
      code: 'MULTIPLE_TRIGGERS',
      category: 'structure',
      message: `Publishable workflow must contain exactly one trigger node (found ${triggers.length}: ${triggers.map((t) => t.id).join(', ')}).`,
    });
  }

  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const seenEdges = new Set<string>();

  for (const nodeId of nodeMap.keys()) {
    adjacency.set(nodeId, []);
    inDegree.set(nodeId, 0);
  }

  for (const edge of edges) {
    const sourceNode = nodeMap.get(edge.from);
    const targetNode = nodeMap.get(edge.to);

    if (!sourceNode) {
      errors.push({
        code: 'UNKNOWN_SOURCE_NODE',
        category: 'structure',
        edge,
        message: `Edge references unknown source node "${edge.from}".`,
      });
      continue;
    }

    if (!targetNode) {
      errors.push({
        code: 'UNKNOWN_TARGET_NODE',
        category: 'structure',
        edge,
        message: `Edge references unknown target node "${edge.to}".`,
      });
      continue;
    }

    if (edge.from === edge.to) {
      errors.push({
        code: 'SELF_LOOP',
        category: 'structure',
        nodeId: edge.from,
        edge,
        message: `Self-loop detected on node "${edge.from}".`,
      });
      continue;
    }

    const edgeKey = `${edge.from}\0${edge.to}\0${edge.port}`;
    if (seenEdges.has(edgeKey)) {
      errors.push({
        code: 'DUPLICATE_EDGE',
        category: 'structure',
        edge,
        message: `Duplicate edge from "${edge.from}" (port "${edge.port}") to "${edge.to}".`,
      });
      continue;
    }
    seenEdges.add(edgeKey);

    const sourceSpec = NODE_REGISTRY_SPEC[sourceNode.type];
    if (!sourceSpec.allowedOutputPorts.includes(edge.port)) {
      errors.push({
        code: 'INVALID_OUTPUT_PORT',
        category: 'structure',
        nodeId: edge.from,
        edge,
        message:
          sourceSpec.allowedOutputPorts.length === 0
            ? `Node "${edge.from}" (${sourceNode.type}) cannot have outgoing edges.`
            : `Node "${edge.from}" (${sourceNode.type}) does not support output port "${edge.port}". Allowed ports: ${sourceSpec.allowedOutputPorts.join(', ')}.`,
      });
    }

    adjacency.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  // Inbound degree policy checks
  for (const node of nodeMap.values()) {
    const spec = NODE_REGISTRY_SPEC[node.type];
    const inbound = inDegree.get(node.id) ?? 0;

    if (inbound < spec.minInboundEdges) {
      errors.push({
        code: 'INSUFFICIENT_INBOUND_EDGES',
        category: 'structure',
        nodeId: node.id,
        message: `Node "${node.id}" (${node.type}) requires at least ${spec.minInboundEdges} inbound edge(s), found ${inbound}.`,
      });
    }

    if (spec.maxInboundEdges !== null && inbound > spec.maxInboundEdges) {
      errors.push({
        code: 'INVALID_INBOUND_EDGES',
        category: 'structure',
        nodeId: node.id,
        message: `Node "${node.id}" (${node.type}) allows at most ${spec.maxInboundEdges} inbound edge(s), found ${inbound}.`,
      });
    }
  }

  // Kahn's topological sort in O(V + E) using an index pointer queue (no Array.shift()).
  const remainingInDegree = new Map(inDegree);
  const queue: string[] = [];
  for (const [nodeId, degree] of remainingInDegree.entries()) {
    if (degree === 0) {
      queue.push(nodeId);
    }
  }

  const topologicalOrder: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    topologicalOrder.push(current);

    const neighbors = adjacency.get(current) ?? [];
    for (const next of neighbors) {
      const nextDegree = (remainingInDegree.get(next) ?? 0) - 1;
      remainingInDegree.set(next, nextDegree);
      if (nextDegree === 0) {
        queue.push(next);
      }
    }
  }

  if (topologicalOrder.length !== nodeMap.size) {
    const cycleNodes = Array.from(remainingInDegree.entries())
      .filter(([, degree]) => degree > 0)
      .map(([nodeId]) => nodeId);
    errors.push({
      code: 'CYCLE_DETECTED',
      category: 'structure',
      message: `Cycle detected in workflow graph involving nodes: ${cycleNodes.join(', ')}.`,
    });
  }

  // Reachability check via O(V + E) BFS starting from the unique trigger node.
  if (triggers.length === 1) {
    const rootId = triggers[0]!.id;
    const visited = new Set<string>([rootId]);
    const bfsQueue: string[] = [rootId];
    let bfsHead = 0;

    while (bfsHead < bfsQueue.length) {
      const current = bfsQueue[bfsHead]!;
      bfsHead += 1;
      for (const next of adjacency.get(current) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          bfsQueue.push(next);
        }
      }
    }

    for (const nodeId of nodeMap.keys()) {
      if (!visited.has(nodeId)) {
        errors.push({
          code: 'UNREACHABLE_NODE',
          category: 'structure',
          nodeId,
          message: `Node "${nodeId}" is not reachable from trigger "${rootId}".`,
        });
      }
    }
  }

  // Exact-action humanApproval binding validation (Phase 8).
  const boundActionTargets = new Map<string, string>();
  for (const node of nodeMap.values()) {
    if (node.type !== 'humanApproval') {
      continue;
    }
    const cfg = (node.config ?? {}) as Record<string, unknown>;
    const targetId =
      typeof cfg.targetActionNodeId === 'string' ? cfg.targetActionNodeId.trim() : '';
    const proposalSourceId =
      typeof cfg.proposalSourceNodeId === 'string' ? cfg.proposalSourceNodeId.trim() : '';

    if (proposalSourceId && !nodeMap.has(proposalSourceId)) {
      errors.push({
        code: 'INVALID_PROPOSAL_SOURCE_NODE',
        category: 'config',
        nodeId: node.id,
        message: `Human approval node "${node.id}" references unknown proposalSourceNodeId "${proposalSourceId}".`,
      });
    }

    if (!targetId) {
      errors.push({
        code: 'MISSING_APPROVAL_TARGET_ACTION',
        category: 'config',
        nodeId: node.id,
        message: `Human approval node "${node.id}" must bind an explicit targetActionNodeId.`,
      });
      continue;
    }

    const targetNode = nodeMap.get(targetId);
    if (!targetNode) {
      errors.push({
        code: 'INVALID_APPROVAL_TARGET_NODE',
        category: 'config',
        nodeId: node.id,
        message: `Human approval node "${node.id}" references unknown targetActionNodeId "${targetId}".`,
      });
      continue;
    }

    if (!isSideEffectingWorkflowNode(targetNode)) {
      errors.push({
        code: 'APPROVAL_TARGET_NOT_MUTATION',
        category: 'config',
        nodeId: node.id,
        message: `Human approval node "${node.id}" target "${targetId}" (${targetNode.type}) is not a side-effecting mutation node.`,
      });
      continue;
    }

    const existingApprover = boundActionTargets.get(targetId);
    if (existingApprover) {
      errors.push({
        code: 'DUPLICATE_APPROVAL_TARGET_BINDING',
        category: 'config',
        nodeId: node.id,
        message: `Action node "${targetId}" is already bound to approval node "${existingApprover}". Each mutation may have at most one approval gate.`,
      });
      continue;
    }
    boundActionTargets.set(targetId, node.id);

    // Ensure the bound target action node is strictly downstream of this approval node via BFS.
    const reachable = new Set<string>();
    const bfs: string[] = [...(adjacency.get(node.id) ?? [])];
    let idx = 0;
    while (idx < bfs.length) {
      const curr = bfs[idx]!;
      idx += 1;
      if (reachable.has(curr)) continue;
      reachable.add(curr);
      for (const nxt of adjacency.get(curr) ?? []) {
        if (!reachable.has(nxt)) bfs.push(nxt);
      }
    }
    if (!reachable.has(targetId)) {
      errors.push({
        code: 'APPROVAL_TARGET_NOT_DOWNSTREAM',
        category: 'structure',
        nodeId: node.id,
        message: `Target action node "${targetId}" must be reachable downstream from humanApproval node "${node.id}".`,
      });
    }
  }

  const structureValid = !errors.some((e) => e.category === 'structure' || e.category === 'limit');
  const configValid = !errors.some((e) => e.category === 'config');
  const unsupportedExecutionNodeTypes = Array.from(
    new Set(
      Array.from(nodeMap.values())
        .filter((node) => !NODE_REGISTRY_SPEC[node.type].executableInCurrentPhase)
        .map((node) => node.type),
    ),
  ).sort();

  return {
    valid: errors.length === 0,
    structureValid,
    configValid,
    executableInCurrentPhase: errors.length === 0 && unsupportedExecutionNodeTypes.length === 0,
    unsupportedExecutionNodeTypes,
    nodeCount: nodeMap.size,
    edgeCount: edges.length,
    topologicalOrder: topologicalOrder.length === nodeMap.size ? topologicalOrder : [],
    errors,
  };
}
