'use client';

import type { NodeRunStatus, NodeRunSummary } from '@flowforge/contracts';
import { Badge } from '@/components/ui/badge';

function nodeBadgeVariant(status: NodeRunStatus): 'teal' | 'amber' | 'rose' | 'neutral' {
  if (status === 'SUCCEEDED') return 'teal';
  if (status === 'FAILED' || status === 'NEEDS_REVIEW') return 'rose';
  if (status === 'SKIPPED' || status === 'CANCELLED' || status === 'PENDING') return 'neutral';
  return 'amber';
}

interface ExecutionNodeInspectorProps {
  nodeRun: NodeRunSummary | null;
}

export function ExecutionNodeInspector({ nodeRun }: ExecutionNodeInspectorProps) {
  if (!nodeRun) {
    return (
      <div className="flex h-full min-h-[200px] flex-col items-center justify-center rounded-lg border border-[#263042] bg-[#10141c] p-6 text-center">
        <p className="text-xs font-medium text-[#cbd5e1]">No node selected</p>
        <p className="mt-1 text-[11px] text-[#64748b]">
          Click any node in the execution graph to inspect its output, attempts, fencing token, and
          timestamps.
        </p>
      </div>
    );
  }

  return (
    <div
      className="space-y-4 rounded-lg border border-[#263042] bg-[#10141c] p-4 text-xs"
      data-testid="execution-node-inspector"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#263042] pb-3">
        <div className="min-w-0">
          <p className="font-mono-tech truncate text-sm font-semibold text-[#eef2f7]">
            {nodeRun.nodeId}
          </p>
          <p className="font-mono-tech text-[10px] text-[#94a3b8]">{nodeRun.nodeType}</p>
        </div>
        <Badge variant={nodeBadgeVariant(nodeRun.status)}>{nodeRun.status}</Badge>
      </div>

      <dl className="grid grid-cols-2 gap-2.5 text-[11px]">
        <div className="rounded border border-[#263042] bg-[#0c0f14] p-2">
          <dt className="text-[#64748b]">Duration</dt>
          <dd className="font-mono-tech mt-0.5 text-[#eef2f7]">
            {nodeRun.durationMs !== null ? `${nodeRun.durationMs} ms` : 'Unavailable'}
          </dd>
        </div>
        <div className="rounded border border-[#263042] bg-[#0c0f14] p-2">
          <dt className="text-[#64748b]">Attempts</dt>
          <dd className="font-mono-tech mt-0.5 text-[#eef2f7]">{nodeRun.attemptCount}</dd>
        </div>
        <div className="rounded border border-[#263042] bg-[#0c0f14] p-2">
          <dt className="text-[#64748b]">Dispatch Gen</dt>
          <dd className="font-mono-tech mt-0.5 text-[#eef2f7]">{nodeRun.dispatchGeneration}</dd>
        </div>
        <div className="rounded border border-[#263042] bg-[#0c0f14] p-2">
          <dt className="text-[#64748b]">Fence Token</dt>
          <dd className="font-mono-tech mt-0.5 text-[#eef2f7]">{nodeRun.fenceToken}</dd>
        </div>
        <div className="rounded border border-[#263042] bg-[#0c0f14] p-2">
          <dt className="text-[#64748b]">Started</dt>
          <dd className="font-mono-tech mt-0.5 text-[#cbd5e1]">
            {nodeRun.startedAt ? new Date(nodeRun.startedAt).toLocaleTimeString() : 'Not started'}
          </dd>
        </div>
        <div className="rounded border border-[#263042] bg-[#0c0f14] p-2">
          <dt className="text-[#64748b]">Completed</dt>
          <dd className="font-mono-tech mt-0.5 text-[#cbd5e1]">
            {nodeRun.completedAt ? new Date(nodeRun.completedAt).toLocaleTimeString() : '—'}
          </dd>
        </div>
        {nodeRun.nextAttemptAt && (
          <div className="col-span-2 rounded border border-[#f59e0b]/30 bg-[#f59e0b]/10 p-2">
            <dt className="text-[#fde68a]">Next Retry Scheduled</dt>
            <dd className="font-mono-tech mt-0.5 text-[#fef3c7]">
              {new Date(nodeRun.nextAttemptAt).toLocaleString()}
            </dd>
          </div>
        )}
      </dl>

      {nodeRun.errorMessage && (
        <div className="rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 p-2.5 text-[#fecdd3]">
          <p className="font-mono-tech font-semibold">
            {nodeRun.errorClass ?? 'ERROR'} / {nodeRun.errorCode ?? 'UNKNOWN'}
          </p>
          <p className="mt-1 break-words text-[11px]">{nodeRun.errorMessage}</p>
        </div>
      )}

      <div className="space-y-1.5">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748b]">Output</p>
        {nodeRun.output !== null && nodeRun.output !== undefined ? (
          <pre className="font-mono-tech max-h-48 overflow-auto rounded border border-[#263042] bg-[#0c0f14] p-2.5 text-[11px] text-[#cbd5e1]">
            {JSON.stringify(nodeRun.output, null, 2)}
          </pre>
        ) : (
          <p className="rounded border border-[#263042] bg-[#0c0f14] px-2.5 py-2 text-[11px] text-[#64748b]">
            No output recorded.
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748b]">
          Attempt History ({nodeRun.attempts.length})
        </p>
        {nodeRun.attempts.length === 0 ? (
          <p className="text-[11px] text-[#64748b]">No execution attempts yet.</p>
        ) : (
          <div className="space-y-1">
            {nodeRun.attempts.map((attempt) => (
              <div
                key={attempt.id}
                className="font-mono-tech flex flex-wrap items-center justify-between gap-1 rounded border border-[#263042] bg-[#0c0f14] px-2.5 py-1.5 text-[10px] text-[#cbd5e1]"
              >
                <span className="break-all">
                  #{attempt.attemptNo} · {attempt.status} · fence={attempt.fenceToken} ·{' '}
                  {attempt.workerId}
                </span>
                <span className="shrink-0 text-[#94a3b8]">
                  {attempt.durationMs !== null ? `${attempt.durationMs}ms` : 'active'}
                  {attempt.errorCode ? ` · ${attempt.errorCode}` : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
