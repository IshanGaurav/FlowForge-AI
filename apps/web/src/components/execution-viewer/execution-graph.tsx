'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type OnNodesChange,
} from '@xyflow/react';
import type {
  EdgeRunSummary,
  NodeRunSummary,
  NodeType,
  WorkflowDefinition,
  WorkflowLayout,
} from '@flowforge/contracts';
import { buildStableEdgeId, computeDeterministicLayout } from '@/lib/workflow-canvas-adapter';
import { ExecutionNodeCard, type ExecutionCanvasNode } from './execution-node';

const NODE_TYPES = { executionNode: ExecutionNodeCard };

interface ExecutionGraphProps {
  definition: WorkflowDefinition;
  layout?: WorkflowLayout | null;
  nodeRuns: readonly NodeRunSummary[];
  edgeRuns: readonly EdgeRunSummary[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string | null) => void;
}

function getEdgeStroke(state: EdgeRunSummary['state'] | undefined) {
  if (state === 'ACTIVE') {
    return { stroke: '#14b8a6', strokeWidth: 2.5, opacity: 1, strokeDasharray: undefined };
  }
  if (state === 'INACTIVE') {
    return { stroke: '#475569', strokeWidth: 1.5, opacity: 0.65, strokeDasharray: '5 4' };
  }
  return { stroke: '#64748b', strokeWidth: 1.5, opacity: 0.85, strokeDasharray: undefined };
}

function ExecutionGraphInner({
  definition,
  layout,
  nodeRuns,
  edgeRuns,
  selectedNodeId,
  onSelectNode,
}: ExecutionGraphProps) {
  const reactFlow = useReactFlow<ExecutionCanvasNode, Edge>();
  const [measuredById, setMeasuredById] = useState<
    Record<string, { width: number; height: number }>
  >({});

  const handleNodesChange: OnNodesChange<ExecutionCanvasNode> = useCallback((changes) => {
    const dimChanges = changes.getByType('dimensions');
    if (dimChanges.length === 0) return;
    setMeasuredById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const ch of dimChanges) {
        if (ch.dimensions && ch.dimensions.width > 0 && ch.dimensions.height > 0) {
          const existing = prev[ch.id];
          if (
            !existing ||
            existing.width !== ch.dimensions.width ||
            existing.height !== ch.dimensions.height
          ) {
            next[ch.id] = { width: ch.dimensions.width, height: ch.dimensions.height };
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const { nodes, edges } = useMemo(() => {
    const fallbackLayout = computeDeterministicLayout(definition);
    const nodeRunMap = new Map(nodeRuns.map((nr) => [nr.nodeId, nr]));
    const edgeRunMap = new Map(
      edgeRuns.map((er) => [`${er.fromNodeId}:${er.port}->${er.toNodeId}`, er]),
    );

    const mappedNodes: ExecutionCanvasNode[] = definition.nodes.map((node) => {
      const pos = layout?.nodes[node.id] ?? fallbackLayout.nodes[node.id] ?? { x: 80, y: 120 };
      const nr = nodeRunMap.get(node.id);
      const measured = measuredById[node.id];
      return {
        id: node.id,
        type: 'executionNode',
        position: { x: Math.round(pos.x), y: Math.round(pos.y) },
        selected: node.id === selectedNodeId,
        ...(measured ? { measured } : {}),
        data: {
          nodeType: node.type as NodeType,
          label: node.label,
          status: nr?.status ?? 'PENDING',
          attemptCount: nr?.attemptCount ?? 0,
          durationMs: nr?.durationMs ?? null,
        },
      };
    });

    const mappedEdges: Edge[] = definition.edges.map((edge) => {
      const er = edgeRunMap.get(`${edge.from}:${edge.port}->${edge.to}`);
      const style = getEdgeStroke(er?.state);
      const label =
        edge.port === 'default'
          ? er?.state === 'INACTIVE'
            ? 'inactive'
            : undefined
          : er?.state
            ? `${edge.port} (${er.state.toLowerCase()})`
            : edge.port;
      return {
        id: buildStableEdgeId(edge.from, edge.to, edge.port),
        source: edge.from,
        sourceHandle: edge.port,
        target: edge.to,
        type: 'smoothstep',
        animated: er?.state === 'ACTIVE',
        label,
        labelStyle: { fill: '#cbd5e1', fontSize: 10 },
        labelBgStyle: { fill: '#0c0f14', fillOpacity: 0.85 },
        style,
      };
    });

    return { nodes: mappedNodes, edges: mappedEdges };
  }, [definition, layout, nodeRuns, edgeRuns, selectedNodeId, measuredById]);

  const measuredCount = Object.keys(measuredById).length;
  useEffect(() => {
    if (nodes.length === 0) return;
    const timer = setTimeout(() => {
      void reactFlow.fitView({ padding: 0.25, duration: 0 });
    }, 30);
    return () => clearTimeout(timer);
  }, [reactFlow, nodes.length, measuredCount]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={NODE_TYPES}
      onNodesChange={handleNodesChange}
      onNodeClick={(_evt, node) => onSelectNode(node.id)}
      onPaneClick={() => onSelectNode(null)}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable
      fitView
      fitViewOptions={{ padding: 0.3 }}
    >
      <Background color="#1e293b" gap={24} size={1} />
      <Controls showInteractive={false} />
      <MiniMap
        pannable
        zoomable
        nodeColor="#334155"
        maskColor="rgba(12, 15, 20, 0.72)"
        style={{ width: 120, height: 72 }}
        className="hidden sm:block"
      />
    </ReactFlow>
  );
}

export function ExecutionGraph(props: ExecutionGraphProps) {
  return (
    <div
      className="relative h-[420px] w-full overflow-hidden rounded-lg border border-[#263042] bg-[#0b0e13]"
      data-testid="execution-graph"
    >
      <ReactFlowProvider>
        <ExecutionGraphInner {...props} />
      </ReactFlowProvider>
      <div className="pointer-events-none absolute top-2.5 left-2.5 flex flex-wrap items-center gap-2 rounded-md border border-[#263042] bg-[#0c0f14]/90 px-2.5 py-1 text-[10px] text-[#cbd5e1]">
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 bg-[#14b8a6]" /> ACTIVE
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 border-b border-dashed border-[#475569]" /> INACTIVE
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 bg-[#64748b]" /> UNRESOLVED
        </span>
      </div>
    </div>
  );
}
