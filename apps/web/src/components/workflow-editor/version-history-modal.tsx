'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type OnNodesChange,
} from '@xyflow/react';
import { History, RotateCcw, X } from 'lucide-react';
import type { WorkflowDefinition, WorkflowVersionSummary } from '@flowforge/contracts';
import {
  workflowToCanvas,
  type FlowCanvasEdge,
  type FlowCanvasNode,
} from '@/lib/workflow-canvas-adapter';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { WorkflowNodeCard } from './workflow-node';

const READONLY_NODE_TYPES = { flowforgeNode: WorkflowNodeCard };

interface VersionPreviewCanvasProps {
  definition: WorkflowDefinition;
  layout?: WorkflowVersionSummary['layout'];
}

function VersionPreviewCanvasInner({ definition, layout }: VersionPreviewCanvasProps) {
  const reactFlow = useReactFlow<FlowCanvasNode, FlowCanvasEdge>();
  const [measuredById, setMeasuredById] = useState<
    Record<string, { width: number; height: number }>
  >({});

  const handleNodesChange: OnNodesChange<FlowCanvasNode> = useCallback((changes) => {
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

  const preview = useMemo(() => {
    const snap = workflowToCanvas(definition, layout);
    return {
      nodes: snap.nodes.map((node) => {
        const measured = measuredById[node.id];
        return measured ? { ...node, measured } : node;
      }),
      edges: snap.edges,
    };
  }, [definition, layout, measuredById]);

  const measuredCount = Object.keys(measuredById).length;
  useEffect(() => {
    const timer = setTimeout(() => {
      void reactFlow.fitView({ padding: 0.25, duration: 0 });
    }, 30);
    return () => clearTimeout(timer);
  }, [reactFlow, preview.nodes.length, measuredCount]);

  return (
    <ReactFlow
      nodes={preview.nodes}
      edges={preview.edges}
      nodeTypes={READONLY_NODE_TYPES}
      onNodesChange={handleNodesChange}
      fitView
      fitViewOptions={{ padding: 0.25 }}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
    >
      <Background color="#1f2937" gap={24} size={1} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

interface VersionHistoryModalProps {
  versions: readonly WorkflowVersionSummary[];
  activeVersionId: string | null;
  canRestore: boolean;
  onRestore: (version: WorkflowVersionSummary) => void;
  onClose: () => void;
}

export function VersionHistoryModal({
  versions,
  activeVersionId,
  canRestore,
  onRestore,
  onClose,
}: VersionHistoryModalProps) {
  const [selectedId, setSelectedId] = useState<string | null>(versions[0]?.id ?? null);
  const selected = versions.find((v) => v.id === selectedId) ?? versions[0] ?? null;

  const selectedDefinition = useMemo(() => {
    if (!selected?.definition || typeof selected.definition !== 'object') return null;
    const candidate = selected.definition as Partial<WorkflowDefinition>;
    if (Array.isArray(candidate.nodes) && Array.isArray(candidate.edges)) {
      return candidate as WorkflowDefinition;
    }
    return null;
  }, [selected]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Published version history"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div className="flex h-[82vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-[#263042] bg-[#10141c] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#263042] px-5 py-3">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-[#f59e0b]" />
            <h2 className="text-sm font-semibold text-[#eef2f7]">
              Published Version History ({versions.length})
            </h2>
          </div>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close version history">
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[260px_1fr]">
          <div className="space-y-2 overflow-y-auto border-b border-[#263042] p-3 md:border-r md:border-b-0">
            {versions.length === 0 ? (
              <p className="text-xs text-[#64748b]">No published versions yet.</p>
            ) : (
              versions.map((ver) => (
                <button
                  key={ver.id}
                  type="button"
                  onClick={() => setSelectedId(ver.id)}
                  className={`w-full rounded-md border p-3 text-left transition-colors cursor-pointer ${
                    selected?.id === ver.id
                      ? 'border-[#f59e0b] bg-[#1b2230]'
                      : 'border-[#263042] bg-[#151b26] hover:border-[#344158]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#eef2f7]">v{ver.version}</span>
                    {ver.id === activeVersionId && <Badge variant="teal">Active</Badge>}
                  </div>
                  <p className="mt-1 font-mono-tech text-[10px] text-[#94a3b8]">
                    {new Date(ver.publishedAt).toLocaleString()}
                  </p>
                  <p className="mt-1 truncate font-mono-tech text-[9px] text-[#64748b]">
                    {ver.digest}
                  </p>
                </button>
              ))
            )}
          </div>

          <div className="flex min-h-0 flex-col">
            {selected ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#263042] px-4 py-2.5 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium text-[#eef2f7]">
                      Immutable Snapshot v{selected.version}
                    </p>
                    <p className="truncate font-mono-tech text-[10px] text-[#64748b]">
                      sha256: {selected.digest}
                    </p>
                  </div>
                  {canRestore && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        onRestore(selected);
                        onClose();
                      }}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Restore as Draft
                    </Button>
                  )}
                </div>
                <div className="relative min-h-[260px] flex-1 bg-[#0b0e13]">
                  {selectedDefinition ? (
                    <ReactFlowProvider key={selected.id}>
                      <VersionPreviewCanvasInner
                        definition={selectedDefinition}
                        layout={selected.layout}
                      />
                    </ReactFlowProvider>
                  ) : (
                    <pre className="h-full overflow-auto p-4 font-mono-tech text-[11px] text-[#cbd5e1]">
                      {JSON.stringify(selected.definition, null, 2)}
                    </pre>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-xs text-[#64748b]">
                Select a version to inspect its immutable graph snapshot.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
