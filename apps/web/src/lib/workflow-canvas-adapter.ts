import type { Edge, Node } from '@xyflow/react';
import {
  NODE_REGISTRY_SPEC,
  TRIGGER_NODE_TYPE_SET,
  WORKFLOW_LAYOUT_SCHEMA_VERSION,
  WORKFLOW_MAX_EDGES,
  WORKFLOW_MAX_NODES,
  WORKFLOW_SCHEMA_VERSION,
  type NodePosition,
  type NodeType,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowLayout,
  type WorkflowNode,
  type WorkflowViewport,
} from '@flowforge/contracts';

export interface CanvasNodeData extends Record<string, unknown> {
  readonly nodeType: NodeType;
  readonly label?: string;
  readonly config: Record<string, unknown>;
  readonly hasError?: boolean;
}

export type FlowCanvasNode = Node<CanvasNodeData, 'flowforgeNode'>;
export type FlowCanvasEdge = Edge<{ readonly port: string }>;

export interface CanvasSnapshot {
  readonly nodes: FlowCanvasNode[];
  readonly edges: FlowCanvasEdge[];
}

export interface CanvasConnectionValidationResult {
  readonly valid: boolean;
  readonly code?:
    | 'UNKNOWN_NODE'
    | 'SELF_LOOP'
    | 'DUPLICATE_EDGE'
    | 'INVALID_OUTPUT_PORT'
    | 'TRIGGER_INBOUND_FORBIDDEN'
    | 'OUTPUT_OUTBOUND_FORBIDDEN'
    | 'CYCLE_DETECTED'
    | 'MAX_EDGES_EXCEEDED';
  readonly message?: string;
}

const LAYER_GAP_X = 280;
const ROW_GAP_Y = 130;

export function buildStableEdgeId(from: string, to: string, port: string): string {
  return `e:${from}:${port}->${to}`;
}

/**
 * Deterministic layered auto-layout using Kahn topological layering in O(V + E).
 * Handles disconnected or cyclic draft graphs safely without looping indefinitely.
 */
export function computeDeterministicLayout(definition: WorkflowDefinition): WorkflowLayout {
  const nodeIds = definition.nodes.map((n) => n.id);
  const nodeSet = new Set(nodeIds);
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  const layer = new Map<string, number>();

  for (const id of nodeIds) {
    inDegree.set(id, 0);
    adjacency.set(id, []);
    layer.set(id, 0);
  }

  for (const edge of definition.edges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to) || edge.from === edge.to) {
      continue;
    }
    adjacency.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    const currentLayer = layer.get(current) ?? 0;

    for (const next of adjacency.get(current) ?? []) {
      const candidate = currentLayer + 1;
      if (candidate > (layer.get(next) ?? 0)) {
        layer.set(next, candidate);
      }
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  const columns = new Map<number, string[]>();
  for (const id of nodeIds) {
    const col = layer.get(id) ?? 0;
    const bucket = columns.get(col);
    if (bucket) bucket.push(id);
    else columns.set(col, [id]);
  }

  const positions: Record<string, NodePosition> = {};
  const sortedCols = Array.from(columns.keys()).sort((a, b) => a - b);
  for (const col of sortedCols) {
    const ids = columns.get(col)!.sort();
    const offsetY = ((ids.length - 1) * ROW_GAP_Y) / 2;
    ids.forEach((id, idx) => {
      positions[id] = {
        x: Math.round(col * LAYER_GAP_X + 60),
        y: Math.round(idx * ROW_GAP_Y - offsetY + 220),
      };
    });
  }

  return {
    schemaVersion: WORKFLOW_LAYOUT_SCHEMA_VERSION,
    nodes: positions,
  };
}

/**
 * Converts canonical executable workflow definition + separate optional layout metadata
 * into React Flow nodes and edges. Falls back to deterministic layering for older workflows.
 */
export function workflowToCanvas(
  definition: WorkflowDefinition,
  layout?: WorkflowLayout | null,
): CanvasSnapshot {
  const fallbackLayout = computeDeterministicLayout(definition);
  const nodes: FlowCanvasNode[] = definition.nodes.map((node) => {
    const pos = layout?.nodes[node.id] ?? fallbackLayout.nodes[node.id] ?? { x: 80, y: 120 };
    return {
      id: node.id,
      type: 'flowforgeNode',
      position: { x: Math.round(pos.x), y: Math.round(pos.y) },
      data: {
        nodeType: node.type,
        ...(node.label !== undefined ? { label: node.label } : {}),
        config: structuredClone(node.config ?? {}),
      },
    };
  });

  const edges: FlowCanvasEdge[] = definition.edges.map((edge) => ({
    id: buildStableEdgeId(edge.from, edge.to, edge.port),
    source: edge.from,
    sourceHandle: edge.port,
    target: edge.to,
    label: edge.port === 'default' ? undefined : edge.port,
    data: { port: edge.port },
    type: 'smoothstep',
  }));

  return { nodes, edges };
}

/**
 * Converts React Flow UI state back into the canonical executable definition and a separate
 * presentation layout object. Strips all temporary UI state (selection, dimensions, handles).
 */
export function canvasToWorkflow(
  nodes: readonly FlowCanvasNode[],
  edges: readonly FlowCanvasEdge[],
  viewport?: WorkflowViewport,
): { definition: WorkflowDefinition; layout: WorkflowLayout } {
  const canonicalNodes: WorkflowNode[] = nodes.map((node) => {
    const out: WorkflowNode = {
      id: node.id,
      type: node.data.nodeType,
      config: structuredClone(node.data.config ?? {}),
    };
    if (node.data.label !== undefined && node.data.label.trim().length > 0) {
      out.label = node.data.label.trim();
    }
    return out;
  });

  const canonicalEdges: WorkflowEdge[] = edges.map((edge) => ({
    from: edge.source,
    to: edge.target,
    port: edge.data?.port ?? edge.sourceHandle ?? 'default',
  }));

  const layoutNodes: Record<string, NodePosition> = {};
  for (const node of nodes) {
    layoutNodes[node.id] = {
      x: Math.round(Math.min(100_000, Math.max(-100_000, node.position.x))),
      y: Math.round(Math.min(100_000, Math.max(-100_000, node.position.y))),
    };
  }

  return {
    definition: {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      nodes: canonicalNodes,
      edges: canonicalEdges,
    },
    layout: {
      schemaVersion: WORKFLOW_LAYOUT_SCHEMA_VERSION,
      nodes: layoutNodes,
      ...(viewport
        ? {
            viewport: {
              x: Math.round(viewport.x),
              y: Math.round(viewport.y),
              zoom: Math.min(4, Math.max(0.1, Number(viewport.zoom.toFixed(3)))),
            },
          }
        : {}),
    },
  };
}

/**
 * Immediate UI connection guard preventing self-loops, duplicates, invalid ports,
 * trigger inbound edges, output outbound edges, edge-limit overflow, and cycles.
 * Backend validation remains the final publishing authority.
 */
export function validateCanvasConnection(
  nodes: readonly FlowCanvasNode[],
  edges: readonly FlowCanvasEdge[],
  connection: { source?: string | null; target?: string | null; sourceHandle?: string | null },
): CanvasConnectionValidationResult {
  const from = connection.source;
  const to = connection.target;
  const port = connection.sourceHandle || 'default';

  if (!from || !to) {
    return { valid: false, code: 'UNKNOWN_NODE', message: 'Connection requires valid nodes.' };
  }

  const sourceNode = nodes.find((n) => n.id === from);
  const targetNode = nodes.find((n) => n.id === to);
  if (!sourceNode || !targetNode) {
    return {
      valid: false,
      code: 'UNKNOWN_NODE',
      message: 'Connection references a node that does not exist on the canvas.',
    };
  }

  if (from === to) {
    return {
      valid: false,
      code: 'SELF_LOOP',
      message: 'Self-loops are not allowed in workflow DAGs.',
    };
  }

  if (edges.length >= WORKFLOW_MAX_EDGES) {
    return {
      valid: false,
      code: 'MAX_EDGES_EXCEEDED',
      message: `Maximum edge limit (${WORKFLOW_MAX_EDGES}) reached.`,
    };
  }

  const sourceSpec = NODE_REGISTRY_SPEC[sourceNode.data.nodeType];
  if (sourceSpec.allowedOutputPorts.length === 0) {
    return {
      valid: false,
      code: 'OUTPUT_OUTBOUND_FORBIDDEN',
      message: `Output node "${from}" cannot have outgoing connections.`,
    };
  }

  if (!sourceSpec.allowedOutputPorts.includes(port)) {
    return {
      valid: false,
      code: 'INVALID_OUTPUT_PORT',
      message: `Node "${from}" (${sourceNode.data.nodeType}) does not support output port "${port}".`,
    };
  }

  if (TRIGGER_NODE_TYPE_SET.has(targetNode.data.nodeType)) {
    return {
      valid: false,
      code: 'TRIGGER_INBOUND_FORBIDDEN',
      message: `Trigger node "${to}" cannot accept incoming connections.`,
    };
  }

  const duplicate = edges.some(
    (e) =>
      e.source === from &&
      e.target === to &&
      (e.data?.port ?? e.sourceHandle ?? 'default') === port,
  );
  if (duplicate) {
    return {
      valid: false,
      code: 'DUPLICATE_EDGE',
      message: `Connection from "${from}" (${port}) to "${to}" already exists.`,
    };
  }

  // Cycle check: if `from` is already reachable from `to`, adding `from -> to` creates a cycle.
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adjacency.get(edge.source);
    if (list) list.push(edge.target);
    else adjacency.set(edge.source, [edge.target]);
  }
  const visited = new Set<string>([to]);
  const queue: string[] = [to];
  let head = 0;
  while (head < queue.length) {
    const curr = queue[head]!;
    head += 1;
    if (curr === from) {
      return {
        valid: false,
        code: 'CYCLE_DETECTED',
        message: `Adding "${from} → ${to}" would create a cycle.`,
      };
    }
    for (const next of adjacency.get(curr) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return { valid: true };
}

/**
 * Valid default configuration for every registered node type, matching `NODE_REGISTRY_SPEC`.
 */
export function getDefaultNodeConfig(type: NodeType): Record<string, unknown> {
  switch (type) {
    case 'manualTrigger':
      return { description: 'Manual workflow trigger' };
    case 'webhookTrigger':
      return { source: 'github' };
    case 'scheduleTrigger':
      return { cron: '0 9 * * *', timeZone: 'UTC' };
    case 'transform':
      return { fields: { status: 'ok' } };
    case 'condition':
      return { field: 'input.severity', operator: 'equals', value: 'high' };
    case 'join':
      return { strategy: 'waitForAllActive' };
    case 'githubRead':
      return { operation: 'listIssues', owner: 'org-name', repo: 'repo-name' };
    case 'githubAction':
      return { operation: 'addComment', owner: 'org-name', repo: 'repo-name' };
    case 'httpRequest':
      return { method: 'GET', url: 'https://api.example.com/status' };
    case 'slackNotify':
      return { channel: '#engineering', messageTemplate: 'Workflow event received' };
    case 'aiAgent':
      return {
        provider: 'mock',
        model: 'local-default',
        instructions: 'Summarize the incoming engineering event.',
        maxSteps: 3,
        allowedTools: [],
      };
    case 'humanApproval':
      return { summary: 'Review and approve action before continuing', expiryMinutes: 1440 };
    case 'output':
      return {};
  }
}

export function generateUniqueNodeId(type: NodeType, existingIds: ReadonlySet<string>): string {
  const base = type
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 48);

  if (!existingIds.has(base)) {
    return base;
  }
  let counter = 2;
  while (counter <= WORKFLOW_MAX_NODES + 50) {
    const candidate = `${base}_${counter}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
    counter += 1;
  }
  return `${base}_${Date.now()}`;
}

export function createNodeForType(
  type: NodeType,
  existingIds: ReadonlySet<string>,
  position: NodePosition,
): FlowCanvasNode {
  const id = generateUniqueNodeId(type, existingIds);
  return {
    id,
    type: 'flowforgeNode',
    position: { x: Math.round(position.x), y: Math.round(position.y) },
    data: {
      nodeType: type,
      label: NODE_REGISTRY_SPEC[type].label,
      config: getDefaultNodeConfig(type),
    },
  };
}

// --- Undo / Redo History ---

export interface CanvasHistoryState {
  readonly past: readonly CanvasSnapshot[];
  readonly present: CanvasSnapshot;
  readonly future: readonly CanvasSnapshot[];
}

export function createHistory(initial: CanvasSnapshot): CanvasHistoryState {
  return {
    past: [],
    present: structuredClone(initial),
    future: [],
  };
}

export function pushHistory(
  state: CanvasHistoryState,
  next: CanvasSnapshot,
  maxDepth = 40,
): CanvasHistoryState {
  const past = [...state.past, structuredClone(state.present)];
  if (past.length > maxDepth) {
    past.shift();
  }
  return {
    past,
    present: structuredClone(next),
    future: [],
  };
}

export function undoHistory(state: CanvasHistoryState): CanvasHistoryState {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1]!;
  return {
    past: state.past.slice(0, -1),
    present: structuredClone(previous),
    future: [structuredClone(state.present), ...state.future],
  };
}

export function redoHistory(state: CanvasHistoryState): CanvasHistoryState {
  if (state.future.length === 0) return state;
  const next = state.future[0]!;
  return {
    past: [...state.past, structuredClone(state.present)],
    present: structuredClone(next),
    future: state.future.slice(1),
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(',')}}`;
}

export function serializeDraftFingerprint(input: {
  name: string;
  description: string;
  definition: WorkflowDefinition;
  layout: WorkflowLayout;
}): string {
  return stableStringify({
    name: input.name.trim(),
    description: input.description.trim(),
    definition: input.definition,
    layout: {
      schemaVersion: input.layout.schemaVersion,
      nodes: input.layout.nodes,
    },
  });
}

export function isDraftDirty(savedFingerprint: string, currentFingerprint: string): boolean {
  return savedFingerprint !== currentFingerprint;
}
