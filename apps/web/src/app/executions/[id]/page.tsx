'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { AlertTriangle, ArrowLeft, Radio, RefreshCw, RotateCcw, Square } from 'lucide-react';
import type {
  EffectStatus,
  NodeRunStatus,
  WorkflowDefinition,
  WorkflowRunStatus,
} from '@flowforge/contracts';
import { apiRuns, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import type { SseConnectionStatus } from '@/lib/sse-client';
import { useRunEventStream } from '@/lib/use-run-event-stream';
import { AppShell } from '@/components/app-shell';
import { ExecutionGraph } from '@/components/execution-viewer/execution-graph';
import { ExecutionNodeInspector } from '@/components/execution-viewer/execution-node-inspector';
import { AgentStepsPanel } from '@/components/execution-viewer/agent-steps-panel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const TERMINAL_STATUSES = new Set<WorkflowRunStatus>([
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'NEEDS_REVIEW',
]);

function runBadgeVariant(status: WorkflowRunStatus): 'teal' | 'amber' | 'rose' | 'neutral' {
  if (status === 'SUCCEEDED') return 'teal';
  if (status === 'FAILED' || status === 'NEEDS_REVIEW') return 'rose';
  if (status === 'CANCELLED') return 'neutral';
  return 'amber';
}

function nodeBadgeVariant(status: NodeRunStatus): 'teal' | 'amber' | 'rose' | 'neutral' {
  if (status === 'SUCCEEDED') return 'teal';
  if (status === 'FAILED' || status === 'NEEDS_REVIEW') return 'rose';
  if (status === 'SKIPPED' || status === 'CANCELLED' || status === 'PENDING') return 'neutral';
  return 'amber';
}

function effectBadgeVariant(status: EffectStatus): 'teal' | 'amber' | 'rose' | 'neutral' {
  if (status === 'CONFIRMED') return 'teal';
  if (status === 'NEEDS_REVIEW' || status === 'DEFINITELY_FAILED') return 'rose';
  return 'amber';
}

function streamBadgeMeta(status: SseConnectionStatus): {
  label: string;
  variant: 'teal' | 'amber' | 'rose' | 'neutral';
} {
  switch (status) {
    case 'connected':
      return { label: 'Live SSE', variant: 'teal' };
    case 'connecting':
      return { label: 'Connecting SSE', variant: 'amber' };
    case 'reconnecting':
      return { label: 'Reconnecting (polling)', variant: 'amber' };
    case 'disconnected':
      return { label: 'Disconnected', variant: 'rose' };
    case 'closed':
      return { label: 'Stream Closed', variant: 'neutral' };
    default:
      return { label: 'Idle', variant: 'neutral' };
  }
}

export default function ExecutionDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const runId = params.id;
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();

  const {
    run,
    events,
    lastSeq,
    connectionStatus,
    loading,
    error: streamError,
    refresh,
  } = useRunEventStream({
    workspaceId: activeWorkspace?.id ?? null,
    runId: runId ?? null,
    enabled: Boolean(user && activeWorkspace && runId),
    onUnauthorized: handleSessionExpired,
  });

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reconcilingEffectId, setReconcilingEffectId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedNodeId && run && run.nodeRuns.length > 0) {
      setSelectedNodeId(run.nodeRuns[0]!.nodeId);
    }
  }, [run, selectedNodeId]);

  const selectedNodeRun = useMemo(
    () => run?.nodeRuns.find((n) => n.nodeId === selectedNodeId) ?? null,
    [run, selectedNodeId],
  );

  const versionDefinition = useMemo(() => {
    if (!run?.workflowVersionDefinition || typeof run.workflowVersionDefinition !== 'object') {
      return null;
    }
    const candidate = run.workflowVersionDefinition as Partial<WorkflowDefinition>;
    if (Array.isArray(candidate.nodes) && Array.isArray(candidate.edges)) {
      return candidate as WorkflowDefinition;
    }
    return null;
  }, [run?.workflowVersionDefinition]);

  const handleCancel = async () => {
    if (!activeWorkspace || !run || !csrfToken) return;
    setBusy('cancel');
    setActionError(null);
    setNotice(null);
    try {
      const updated = await apiRuns.cancel(activeWorkspace.id, run.id, csrfToken);
      setNotice(`Cancellation requested. Run status: ${updated.status}.`);
      await refresh();
    } catch (err) {
      setActionError(err instanceof ApiClientError ? err.message : 'Failed to cancel run.');
    } finally {
      setBusy(null);
    }
  };

  const handleRerun = async () => {
    if (!activeWorkspace || !run || !csrfToken) return;
    setBusy('rerun');
    setActionError(null);
    setNotice(null);
    try {
      const res = await apiRuns.rerun(activeWorkspace.id, run.id, {}, csrfToken);
      router.push(`/executions/${res.run.id}`);
    } catch (err) {
      setActionError(err instanceof ApiClientError ? err.message : 'Failed to rerun workflow.');
    } finally {
      setBusy(null);
    }
  };

  const handleReconcileEffect = async (effectId: string) => {
    if (!activeWorkspace || !run || !csrfToken) return;
    setReconcilingEffectId(effectId);
    setActionError(null);
    setNotice(null);
    try {
      const res = await apiRuns.reconcileEffect(activeWorkspace.id, run.id, effectId, csrfToken);
      setNotice(`Read-only reconciliation: ${res.reconciliationStatus} — ${res.note}`);
      await refresh();
    } catch (err) {
      setActionError(err instanceof ApiClientError ? err.message : 'Reconciliation check failed.');
    } finally {
      setReconcilingEffectId(null);
    }
  };

  if (!user) {
    return (
      <AppShell title="Execution Detail">
        <Card>
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
          </CardHeader>
          <CardContent>
            <Link href="/login">
              <Button>Sign in</Button>
            </Link>
          </CardContent>
        </Card>
      </AppShell>
    );
  }

  const sseMeta = streamBadgeMeta(connectionStatus);
  const combinedError = actionError ?? streamError;

  return (
    <AppShell
      title={run ? `Execution · ${run.workflowName}` : 'Execution Detail'}
      statusBadge={
        <Badge variant={sseMeta.variant} data-testid="sse-status-badge">
          <Radio className="mr-1 h-3 w-3" />
          {sseMeta.label}
        </Badge>
      }
    >
      <div className="space-y-6 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link href="/executions">
            <Button variant="ghost" size="sm">
              <ArrowLeft className="h-4 w-4" />
              Back to Executions
            </Button>
          </Link>
          {run && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={runBadgeVariant(run.status)} data-testid="run-status-badge">
                {run.status}
              </Badge>
              <Badge variant="neutral">v{run.workflowVersionNumber}</Badge>
              <Button variant="ghost" size="sm" onClick={() => void refresh()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh
              </Button>
              {can('workflows:execute') && !TERMINAL_STATUSES.has(run.status) && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void handleCancel()}
                >
                  <Square className="h-3.5 w-3.5" />
                  {busy === 'cancel' ? 'Cancelling...' : 'Cancel Run'}
                </Button>
              )}
              {can('workflows:execute') && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void handleRerun()}
                  data-testid="rerun-version-btn"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {busy === 'rerun'
                    ? 'Creating Rerun...'
                    : run.approvals && run.approvals.length > 0
                      ? `Rerun v${run.workflowVersionNumber} (Fresh Approval)`
                      : `Rerun v${run.workflowVersionNumber}`}
                </Button>
              )}
            </div>
          )}
        </div>

        {combinedError && (
          <div
            role="alert"
            className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-4 py-3 text-sm text-[#fecdd3] break-words"
          >
            {combinedError}
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="rounded-md border border-[#14b8a6]/40 bg-[#14b8a6]/10 px-4 py-3 text-sm text-[#99f6e4]"
          >
            {notice}
          </div>
        )}

        {loading || !run ? (
          <p className="text-sm text-[#94a3b8]">
            {loading ? 'Loading execution details...' : 'Execution not found.'}
          </p>
        ) : (
          <div className="space-y-6 min-w-0">
            <Card>
              <CardHeader>
                <CardTitle>Run Summary</CardTitle>
                <CardDescription className="break-all">
                  Run ID: <span className="font-mono-tech">{run.id}</span>
                  {run.parentRunId && (
                    <>
                      {' '}
                      · Rerun of{' '}
                      <Link href={`/executions/${run.parentRunId}`} className="underline">
                        {run.parentRunId.slice(0, 8)}
                      </Link>
                    </>
                  )}
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded border border-[#263042] bg-[#121720] p-3">
                  <p className="text-[#94a3b8]">Published Version</p>
                  <p className="font-mono-tech mt-1 text-[#eef2f7]">v{run.workflowVersionNumber}</p>
                </div>
                <div className="rounded border border-[#263042] bg-[#121720] p-3">
                  <p className="text-[#94a3b8]">Duration</p>
                  <p className="font-mono-tech mt-1 text-[#eef2f7]">
                    {run.durationMs !== null ? `${run.durationMs} ms` : 'In progress'}
                  </p>
                </div>
                <div className="rounded border border-[#263042] bg-[#121720] p-3">
                  <p className="text-[#94a3b8]">Stop Reason</p>
                  <p className="font-mono-tech mt-1 text-[#eef2f7]">{run.stopReason ?? '—'}</p>
                </div>
                <div className="rounded border border-[#263042] bg-[#121720] p-3">
                  <p className="text-[#94a3b8]">Stream Cursor</p>
                  <p className="font-mono-tech mt-1 text-[#eef2f7]">seq #{lastSeq}</p>
                </div>
                <div className="rounded border border-[#263042] bg-[#121720] p-3">
                  <p className="text-[#94a3b8]">Trigger</p>
                  <p className="font-mono-tech mt-1 text-[#eef2f7]">
                    {run.triggerType}
                    {run.actorType ? ` · ${run.actorType}` : ''}
                  </p>
                </div>
                {run.triggerOccurrenceKey && (
                  <div className="sm:col-span-2 lg:col-span-3 rounded border border-[#263042] bg-[#121720] p-3">
                    <p className="text-[#94a3b8]">Trigger Occurrence Key</p>
                    <p className="font-mono-tech mt-1 break-all text-[#eef2f7]">
                      {run.triggerOccurrenceKey}
                    </p>
                  </div>
                )}
                {run.status === 'NEEDS_REVIEW' && (
                  <div
                    role="alert"
                    className="sm:col-span-2 lg:col-span-4 flex items-start gap-2 rounded border border-[#f59e0b]/40 bg-[#f59e0b]/10 p-3 text-[#fde68a]"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <p>
                      <strong>Manual review required.</strong> One or more external side effects
                      could not be confirmed safely after a timeout, disconnect, or worker crash.
                      FlowForge AI refused blind resend to prevent duplicate external actions.
                    </p>
                  </div>
                )}
                {run.errorMessage && (
                  <div className="sm:col-span-2 lg:col-span-4 rounded border border-[#f43f5e]/30 bg-[#f43f5e]/10 p-3 text-[#fecdd3] break-words">
                    <span className="font-mono-tech font-semibold">[{run.errorCode}]</span>{' '}
                    {run.errorMessage}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Real-Time Immutable Version Graph + Node Inspector */}
            <div className="grid gap-4 xl:grid-cols-[1.6fr_1fr] min-w-0">
              <Card className="min-w-0">
                <CardHeader className="pb-3">
                  <CardTitle>Execution Graph (Immutable v{run.workflowVersionNumber})</CardTitle>
                  <CardDescription>
                    Rendered strictly from this run&apos;s pinned workflow version snapshot and live
                    durable edge/node states.
                  </CardDescription>
                </CardHeader>
                <CardContent className="min-w-0">
                  {versionDefinition ? (
                    <ExecutionGraph
                      definition={versionDefinition}
                      layout={run.workflowVersionLayout}
                      nodeRuns={run.nodeRuns}
                      edgeRuns={run.edgeRuns}
                      selectedNodeId={selectedNodeId}
                      onSelectNode={setSelectedNodeId}
                    />
                  ) : (
                    <p className="text-xs text-[#94a3b8]">
                      Immutable version graph snapshot unavailable.
                    </p>
                  )}
                </CardContent>
              </Card>

              <div className="min-w-0">
                <ExecutionNodeInspector nodeRun={selectedNodeRun} />
              </div>
            </div>

            {/* Compact Node Runs List */}
            <Card className="min-w-0">
              <CardHeader>
                <CardTitle>Node Runs ({run.nodeRuns.length})</CardTitle>
                <CardDescription>
                  Click a row to focus its full state, output, and attempt history above.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                {run.nodeRuns.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => setSelectedNodeId(node.nodeId)}
                    className={`flex w-full flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                      selectedNodeId === node.nodeId
                        ? 'border-[#f59e0b] bg-[#1b2230]'
                        : 'border-[#263042] bg-[#121720] hover:border-[#344158]'
                    }`}
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-mono-tech text-xs font-semibold text-[#eef2f7] break-all">
                        {node.nodeId}
                      </span>
                      <span className="text-[11px] text-[#94a3b8]">({node.nodeType})</span>
                      <Badge variant={nodeBadgeVariant(node.status)}>{node.status}</Badge>
                    </div>
                    <span className="font-mono-tech text-[10px] text-[#94a3b8]">
                      gen={node.dispatchGeneration} · attempts={node.attemptCount} · fence=
                      {node.fenceToken}
                    </span>
                  </button>
                ))}
              </CardContent>
            </Card>

            {/* Human Approvals & Governance (Phase 8) */}
            {run.approvals && run.approvals.length > 0 && (
              <Card className="min-w-0" data-testid="run-approvals-card">
                <CardHeader>
                  <CardTitle>Human Approvals &amp; Governance ({run.approvals.length})</CardTitle>
                  <CardDescription>
                    Exact-action authorizations bound to immutable proposal digests. Reruns never
                    inherit approvals from previous executions.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-2.5">
                  {run.approvals.map((appr) => (
                    <div
                      key={appr.id}
                      className="space-y-2 rounded-md border border-[#263042] bg-[#121720] p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-tech font-semibold text-[#eef2f7]">
                            {appr.operation}
                          </span>
                          <Badge
                            variant={
                              appr.status === 'APPROVED'
                                ? 'teal'
                                : appr.status === 'PENDING'
                                  ? 'amber'
                                  : 'rose'
                            }
                            data-testid={`approval-status-${appr.id}`}
                          >
                            {appr.status}
                          </Badge>
                          <Badge variant="neutral">{appr.transportMode}</Badge>
                          {appr.sourceIsMock && <Badge variant="amber">MOCK AI</Badge>}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Link href={`/approvals?selected=${appr.id}`}>
                            <Button variant="secondary" size="sm">
                              {appr.status === 'PENDING' ? 'Review & Decide' : 'Inspect Approval'}
                            </Button>
                          </Link>
                          {can('audit:read') && (
                            <Link href={`/audit?runId=${run.id}`}>
                              <Button variant="ghost" size="sm">
                                Audit Trail
                              </Button>
                            </Link>
                          )}
                        </div>
                      </div>
                      <p className="text-[#cbd5e1]">{appr.summary}</p>
                      <p className="font-mono-tech text-[10px] text-[#94a3b8] break-all">
                        dest={appr.destination} · target={appr.targetActionNodeId} · digest=
                        {appr.proposalDigest.slice(0, 16)}… · expires=
                        {new Date(appr.expiresAt).toLocaleString()}
                      </p>
                      {appr.decidedAt && (
                        <p className="text-[11px] text-[#94a3b8]">
                          Decision: <strong className="text-[#eef2f7]">{appr.decision}</strong> by{' '}
                          {appr.decidedByEmail ?? appr.decidedByUserId ?? 'reviewer'} at{' '}
                          {new Date(appr.decidedAt).toLocaleString()}
                          {appr.decisionReason ? ` — "${appr.decisionReason}"` : ''}
                        </p>
                      )}
                      {appr.invalidationReason && (
                        <p className="text-[11px] text-[#fecdd3]">
                          Invalidated: {appr.invalidationReason}
                        </p>
                      )}
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}

            {/* Agent Execution Inspector (Phase 7) */}
            {run.agentSteps && run.agentSteps.length > 0 && (
              <AgentStepsPanel steps={run.agentSteps} />
            )}

            {/* External Effects Ledger (Phase 6) */}
            {run.effects && run.effects.length > 0 && (
              <Card className="min-w-0" data-testid="effects-ledger-card">
                <CardHeader>
                  <CardTitle>External Effects Ledger ({run.effects.length})</CardTitle>
                  <CardDescription>
                    Durable 3-phase intent records guarding side-effecting connector actions.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-2.5">
                  {run.effects.map((eff) => (
                    <div
                      key={eff.id}
                      className="space-y-2 rounded-md border border-[#263042] bg-[#121720] p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-tech font-semibold text-[#eef2f7]">
                            {eff.connectorKind}.{eff.action}
                          </span>
                          <Badge variant={effectBadgeVariant(eff.status)}>{eff.status}</Badge>
                          <Badge variant="neutral">{eff.transportMode}</Badge>
                          <span className="font-mono-tech text-[10px] text-[#64748b]">
                            reconciliations={eff.reconciliationCount}
                          </span>
                        </div>
                        {can('workflows:execute') &&
                          (eff.status === 'IN_FLIGHT' || eff.status === 'NEEDS_REVIEW') && (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={reconcilingEffectId === eff.id}
                              onClick={() => void handleReconcileEffect(eff.id)}
                              data-testid={`reconcile-effect-${eff.id}`}
                            >
                              <RefreshCw className="h-3 w-3" />
                              {reconcilingEffectId === eff.id
                                ? 'Checking...'
                                : 'Reconcile (Read-only)'}
                            </Button>
                          )}
                      </div>
                      <p className="font-mono-tech text-[10px] text-[#94a3b8] break-all">
                        key={eff.logicalEffectKey}
                        {eff.externalRef ? ` · ref=${eff.externalRef}` : ''}
                      </p>
                      {eff.errorMessage && (
                        <p className="text-[11px] text-[#fecdd3] break-words">
                          [{eff.errorCode}] {eff.errorMessage}
                        </p>
                      )}
                      {eff.reconciliationLog.length > 0 && (
                        <div className="space-y-1 border-t border-[#263042] pt-2">
                          {eff.reconciliationLog.map((entry, idx) => (
                            <p
                              key={`${eff.id}-recon-${idx}`}
                              className="font-mono-tech text-[10px] text-[#cbd5e1] break-words"
                            >
                              [{entry.source} · {entry.status}] {entry.note}
                            </p>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}

            {/* Durable Ordered Execution Events */}
            <Card className="min-w-0">
              <CardHeader>
                <CardTitle>Ordered Execution Events ({events.length})</CardTitle>
                <CardDescription>
                  Streamed via SSE from PostgreSQL execution_events (resume cursor: seq #{lastSeq}).
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-1.5 min-w-0">
                {events.length === 0 ? (
                  <p className="text-xs text-[#94a3b8]">No execution events recorded yet.</p>
                ) : (
                  events.map((evt) => (
                    <div
                      key={evt.id}
                      className="font-mono-tech flex flex-col gap-1 rounded border border-[#263042] bg-[#0c0f14] px-3 py-2 text-[11px] sm:flex-row sm:items-start sm:justify-between min-w-0"
                    >
                      <div className="min-w-0 flex-1 break-all">
                        <span className="text-[#f59e0b]">#{evt.seq}</span>{' '}
                        <span className="text-[#eef2f7]">{evt.type}</span>{' '}
                        <span className="text-[#64748b]">{JSON.stringify(evt.payload)}</span>
                      </div>
                      <span className="shrink-0 text-[10px] text-[#64748b]">
                        {new Date(evt.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                  ))
                )}
              </CardContent>
            </Card>
          </div>
        )}
      </div>
    </AppShell>
  );
}
