'use client';

import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import {
  AlertTriangle,
  Bot,
  CheckSquare,
  Clock,
  Flag,
  GitBranch,
  Globe,
  Merge,
  MessageSquare,
  Play,
  SlidersHorizontal,
  Webhook,
} from 'lucide-react';
import { NODE_REGISTRY_SPEC, TRIGGER_NODE_TYPE_SET, type NodeType } from '@flowforge/contracts';
import type { FlowCanvasNode } from '@/lib/workflow-canvas-adapter';
import { cn } from '@/lib/utils';

export function getNodeCategoryIcon(nodeType: NodeType) {
  switch (nodeType) {
    case 'manualTrigger':
      return Play;
    case 'webhookTrigger':
      return Webhook;
    case 'scheduleTrigger':
      return Clock;
    case 'transform':
      return SlidersHorizontal;
    case 'condition':
      return GitBranch;
    case 'join':
      return Merge;
    case 'githubRead':
    case 'githubAction':
      return GitBranch;
    case 'httpRequest':
      return Globe;
    case 'slackNotify':
      return MessageSquare;
    case 'aiAgent':
      return Bot;
    case 'humanApproval':
      return CheckSquare;
    case 'output':
      return Flag;
  }
}

export interface WorkflowNodeViewProps extends NodeProps<FlowCanvasNode> {
  hasError?: boolean;
}

function WorkflowNodeComponent({ id, data, selected }: WorkflowNodeViewProps) {
  const spec = NODE_REGISTRY_SPEC[data.nodeType];
  const Icon = getNodeCategoryIcon(data.nodeType);
  const isTrigger = TRIGGER_NODE_TYPE_SET.has(data.nodeType);
  const isCondition = data.nodeType === 'condition';
  const hasOutputPorts = spec.allowedOutputPorts.length > 0;
  const hasError = Boolean((data as Record<string, unknown>).hasError);

  const accentBorder =
    spec.category === 'trigger'
      ? 'border-l-[#f59e0b]'
      : spec.category === 'logic'
        ? 'border-l-[#14b8a6]'
        : spec.category === 'output'
          ? 'border-l-[#38bdf8]'
          : 'border-l-[#64748b]';

  return (
    <div
      data-testid={`canvas-node-${id}`}
      className={cn(
        'min-w-[200px] max-w-[240px] rounded-lg border border-l-[3px] bg-[#151b26] px-3 py-2.5 shadow-lg transition-colors',
        accentBorder,
        selected
          ? 'border-[#f59e0b] ring-2 ring-[#f59e0b]/40'
          : hasError
            ? 'border-[#f43f5e]/80'
            : 'border-[#263042] hover:border-[#344158]',
      )}
    >
      {!isTrigger && (
        <Handle
          type="target"
          position={Position.Left}
          aria-label={`Input for ${id}`}
          className="!h-3 !w-3 !border-2 !border-[#0c0f14] !bg-[#94a3b8] hover:!bg-[#f59e0b]"
        />
      )}

      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#0c0f14] text-[#eef2f7]">
            <Icon className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-[#eef2f7]">
              {data.label || spec.label}
            </p>
            <p className="font-mono-tech truncate text-[10px] text-[#94a3b8]">{id}</p>
          </div>
        </div>
        {hasError && (
          <AlertTriangle
            className="h-3.5 w-3.5 shrink-0 text-[#f43f5e]"
            aria-label="Validation error"
          />
        )}
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 border-t border-[#263042]/80 pt-1.5">
        <span className="font-mono-tech text-[10px] text-[#64748b]">{data.nodeType}</span>
        {spec.executableInCurrentPhase ? (
          <span className="rounded bg-[#14b8a6]/15 px-1.5 py-0.5 text-[9px] font-medium text-[#5eead4]">
            Executable
          </span>
        ) : (
          <span className="rounded bg-[#334155]/50 px-1.5 py-0.5 text-[9px] font-medium text-[#94a3b8]">
            Pending
          </span>
        )}
      </div>

      {isCondition ? (
        <>
          <Handle
            id="true"
            type="source"
            position={Position.Right}
            style={{ top: '36%' }}
            aria-label={`True branch output for ${id}`}
            className="!h-3 !w-3 !border-2 !border-[#0c0f14] !bg-[#14b8a6] hover:!scale-110"
          />
          <span className="pointer-events-none absolute -right-10 top-[27%] rounded bg-[#0b0e13]/90 px-1 font-mono-tech text-[9px] font-medium text-[#5eead4]">
            true
          </span>
          <Handle
            id="false"
            type="source"
            position={Position.Right}
            style={{ top: '72%' }}
            aria-label={`False branch output for ${id}`}
            className="!h-3 !w-3 !border-2 !border-[#0c0f14] !bg-[#f43f5e] hover:!scale-110"
          />
          <span className="pointer-events-none absolute -right-11 top-[63%] rounded bg-[#0b0e13]/90 px-1 font-mono-tech text-[9px] font-medium text-[#fda4af]">
            false
          </span>
        </>
      ) : (
        hasOutputPorts && (
          <Handle
            id="default"
            type="source"
            position={Position.Right}
            aria-label={`Output for ${id}`}
            className="!h-3 !w-3 !border-2 !border-[#0c0f14] !bg-[#f59e0b] hover:!scale-110"
          />
        )
      )}
    </div>
  );
}

export const WorkflowNodeCard = memo(WorkflowNodeComponent);
