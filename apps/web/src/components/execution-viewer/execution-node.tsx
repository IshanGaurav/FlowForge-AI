'use client';

import { memo } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Loader2,
  PauseCircle,
  SkipForward,
  XCircle,
} from 'lucide-react';
import {
  NODE_REGISTRY_SPEC,
  TRIGGER_NODE_TYPE_SET,
  type NodeRunStatus,
  type NodeType,
} from '@flowforge/contracts';
import { getNodeCategoryIcon } from '@/components/workflow-editor/workflow-node';
import { cn } from '@/lib/utils';

export interface ExecutionNodeData extends Record<string, unknown> {
  readonly nodeType: NodeType;
  readonly label?: string;
  readonly status: NodeRunStatus;
  readonly attemptCount: number;
  readonly durationMs: number | null;
}

export type ExecutionCanvasNode = Node<ExecutionNodeData, 'executionNode'>;

function getStatusMeta(status: NodeRunStatus) {
  switch (status) {
    case 'SUCCEEDED':
      return {
        label: 'SUCCEEDED',
        Icon: CheckCircle2,
        border: 'border-[#14b8a6]/80',
        badge: 'bg-[#14b8a6]/15 text-[#5eead4]',
        spin: false,
      };
    case 'RUNNING':
      return {
        label: 'RUNNING',
        Icon: Loader2,
        border: 'border-[#f59e0b]',
        badge: 'bg-[#f59e0b]/20 text-[#fde68a]',
        spin: true,
      };
    case 'READY':
      return {
        label: 'READY',
        Icon: Clock,
        border: 'border-[#38bdf8]/80',
        badge: 'bg-[#38bdf8]/15 text-[#7dd3fc]',
        spin: false,
      };
    case 'RETRY_WAIT':
      return {
        label: 'RETRY_WAIT',
        Icon: Clock,
        border: 'border-[#f59e0b]/70',
        badge: 'bg-[#f59e0b]/15 text-[#fde68a]',
        spin: false,
      };
    case 'FAILED':
      return {
        label: 'FAILED',
        Icon: XCircle,
        border: 'border-[#f43f5e]',
        badge: 'bg-[#f43f5e]/20 text-[#fecdd3]',
        spin: false,
      };
    case 'NEEDS_REVIEW':
      return {
        label: 'NEEDS_REVIEW',
        Icon: AlertTriangle,
        border: 'border-[#f43f5e]/80',
        badge: 'bg-[#f43f5e]/15 text-[#fda4af]',
        spin: false,
      };
    case 'WAITING_APPROVAL':
      return {
        label: 'WAITING_APPROVAL',
        Icon: PauseCircle,
        border: 'border-[#a78bfa]/70',
        badge: 'bg-[#a78bfa]/15 text-[#ddd6fe]',
        spin: false,
      };
    case 'SKIPPED':
      return {
        label: 'SKIPPED',
        Icon: SkipForward,
        border: 'border-[#475569] border-dashed',
        badge: 'bg-[#334155]/60 text-[#cbd5e1]',
        spin: false,
      };
    case 'CANCELLED':
      return {
        label: 'CANCELLED',
        Icon: Ban,
        border: 'border-[#475569]',
        badge: 'bg-[#334155]/60 text-[#cbd5e1]',
        spin: false,
      };
    case 'PENDING':
    default:
      return {
        label: 'PENDING',
        Icon: Clock,
        border: 'border-[#263042]',
        badge: 'bg-[#1e293b] text-[#94a3b8]',
        spin: false,
      };
  }
}

function ExecutionNodeComponent({ id, data, selected }: NodeProps<ExecutionCanvasNode>) {
  const spec = NODE_REGISTRY_SPEC[data.nodeType];
  const CategoryIcon = getNodeCategoryIcon(data.nodeType);
  const statusMeta = getStatusMeta(data.status);
  const StatusIcon = statusMeta.Icon;
  const isTrigger = TRIGGER_NODE_TYPE_SET.has(data.nodeType);
  const isCondition = data.nodeType === 'condition';
  const hasOutputPorts = spec ? spec.allowedOutputPorts.length > 0 : false;

  return (
    <div
      data-testid={`exec-node-${id}`}
      data-status={data.status}
      className={cn(
        'min-w-[205px] max-w-[245px] rounded-lg border bg-[#151b26] px-3 py-2.5 shadow-lg transition-colors',
        statusMeta.border,
        selected && 'ring-2 ring-[#f59e0b]/70',
      )}
    >
      {!isTrigger && (
        <Handle
          type="target"
          position={Position.Left}
          isConnectable={false}
          className="!h-2.5 !w-2.5 !border-2 !border-[#0c0f14] !bg-[#94a3b8]"
        />
      )}

      <div className="flex items-start gap-2">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#0c0f14] text-[#cbd5e1]">
          <CategoryIcon className="h-3.5 w-3.5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-semibold text-[#eef2f7]">
            {data.label || spec?.label || data.nodeType}
          </p>
          <p className="font-mono-tech truncate text-[10px] text-[#94a3b8]">{id}</p>
        </div>
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 border-t border-[#263042]/80 pt-1.5">
        <span
          className={cn(
            'inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono-tech text-[9px] font-semibold',
            statusMeta.badge,
          )}
        >
          <StatusIcon className={cn('h-2.5 w-2.5', statusMeta.spin && 'animate-spin')} />
          {statusMeta.label}
        </span>
        <span className="font-mono-tech text-[9px] text-[#94a3b8]">
          {data.durationMs !== null ? `${data.durationMs}ms` : `#${data.attemptCount}`}
        </span>
      </div>

      {isCondition ? (
        <>
          <Handle
            id="true"
            type="source"
            position={Position.Right}
            isConnectable={false}
            style={{ top: '36%' }}
            className="!h-2.5 !w-2.5 !border-2 !border-[#0c0f14] !bg-[#14b8a6]"
          />
          <Handle
            id="false"
            type="source"
            position={Position.Right}
            isConnectable={false}
            style={{ top: '72%' }}
            className="!h-2.5 !w-2.5 !border-2 !border-[#0c0f14] !bg-[#f43f5e]"
          />
        </>
      ) : (
        hasOutputPorts && (
          <Handle
            id="default"
            type="source"
            position={Position.Right}
            isConnectable={false}
            className="!h-2.5 !w-2.5 !border-2 !border-[#0c0f14] !bg-[#f59e0b]"
          />
        )
      )}
    </div>
  );
}

export const ExecutionNodeCard = memo(ExecutionNodeComponent);
