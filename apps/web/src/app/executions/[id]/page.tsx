'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, RotateCcw, Square } from 'lucide-react';
import type {
  ExecutionEventItem,
  NodeRunStatus,
  WorkflowRunDetail,
  WorkflowRunStatus,
} from '@flowforge/contracts';
import { apiRuns, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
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

export default function ExecutionDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const runId = params.id;
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();

  const [run, setRun] = useState<WorkflowRunDetail | null>(null);
  const [events, setEvents] = useState<ExecutionEventItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadSnapshot = useCallback(async () => {
    if (!activeWorkspace || !runId) {
      setLoading(false);
      return;
    }
    try {
      const [detail, evtRes] = await Promise.all([
        apiRuns.get(activeWorkspace.id, runId),
        apiRuns.events(activeWorkspace.id, runId, 0, 200),
      ]);
      setRun(detail);
      setEvents(evtRes.events);
      setError(null);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load execution.');
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace, runId, handleSessionExpired]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  // Bounded polling while the run is non-terminal; stops automatically upon completion or unmount.
  useEffect(() => {
    if (!run || TERMINAL_STATUSES.has(run.status) || !activeWorkspace) {
      return;
    }
    const timer = setInterval(() => {
      void loadSnapshot();
    }, 1500);
    return () => clearInterval(timer);
  }, [run, activeWorkspace, loadSnapshot]);

  const handleCancel = async () => {
    if (!activeWorkspace || !run || !csrfToken) return;
    setBusy('cancel');
    setError(null);
    setNotice(null);
    try {
      const updated = await apiRuns.cancel(activeWorkspace.id, run.id, csrfToken);
      setNotice(`Cancellation requested. Run status: ${updated.status}.`);
      await loadSnapshot();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to cancel run.');
    } finally {
      setBusy(null);
    }
  };

  const handleRerun = async () => {
    if (!activeWorkspace || !run || !csrfToken) return;
    setBusy('rerun');
    setError(null);
    setNotice(null);
    try {
      const res = await apiRuns.rerun(activeWorkspace.id, run.id, {}, csrfToken);
      router.push(`/executions/${res.run.id}`);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to rerun workflow.');
    } finally {
      setBusy(null);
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

  return (
    <AppShell title={run ? `Execution · ${run.workflowName}` : 'Execution Detail'}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link href="/executions">
            <Button variant="ghost" size="sm">
              <ArrowLeft className="h-4 w-4" />
              Back to Executions
            </Button>
          </Link>
          {run && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={runBadgeVariant(run.status)}>{run.status}</Badge>
              <Badge variant="neutral">v{run.workflowVersionNumber}</Badge>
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
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {busy === 'rerun' ? 'Creating Rerun...' : 'Rerun Version'}
                </Button>
              )}
            </div>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-4 py-3 text-sm text-[#fecdd3]"
          >
            {error}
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
          <div className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle>Run Summary</CardTitle>
                <CardDescription>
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
              <CardContent className="grid gap-3 text-xs sm:grid-cols-4">
                <div className="rounded border border-[#263042] bg-[#121720] p-3">
                  <p className="text-[#94a3b8]">Status</p>
                  <p className="mt-1 font-semibold text-[#eef2f7]">{run.status}</p>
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
                  <p className="text-[#94a3b8]">Idempotency Key</p>
                  <p className="font-mono-tech mt-1 truncate text-[#eef2f7]">
                    {run.idempotencyKey ?? '—'}
                  </p>
                </div>
                {run.errorMessage && (
                  <div className="sm:col-span-4 rounded border border-[#f43f5e]/30 bg-[#f43f5e]/10 p-3 text-[#fecdd3]">
                    <span className="font-mono-tech font-semibold">[{run.errorCode}]</span>{' '}
                    {run.errorMessage}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Node Runs ({run.nodeRuns.length})</CardTitle>
                <CardDescription>
                  Durable node state, fencing tokens, outputs, and attempt history.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {run.nodeRuns.map((node) => (
                  <div
                    key={node.id}
                    className="rounded-md border border-[#263042] bg-[#121720] p-4 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-tech text-xs font-semibold text-[#eef2f7]">
                          {node.nodeId}
                        </span>
                        <span className="text-[11px] text-[#94a3b8]">({node.nodeType})</span>
                        <Badge variant={nodeBadgeVariant(node.status)}>{node.status}</Badge>
                      </div>
                      <span className="font-mono-tech text-[10px] text-[#94a3b8]">
                        gen={node.dispatchGeneration} · attempts={node.attemptCount} · fence=
                        {node.fenceToken}
                      </span>
                    </div>

                    {node.errorMessage && (
                      <p className="text-xs text-[#fecdd3]">
                        [{node.errorClass}/{node.errorCode}] {node.errorMessage}
                      </p>
                    )}

                    {node.output !== null && node.output !== undefined && (
                      <pre className="font-mono-tech max-h-40 overflow-auto rounded border border-[#263042] bg-[#0c0f14] p-2.5 text-[11px] text-[#cbd5e1]">
                        {JSON.stringify(node.output, null, 2)}
                      </pre>
                    )}

                    {node.attempts.length > 0 && (
                      <div className="space-y-1 pt-1">
                        <p className="text-[10px] uppercase tracking-wider text-[#64748b]">
                          Attempt History
                        </p>
                        {node.attempts.map((attempt) => (
                          <div
                            key={attempt.id}
                            className="font-mono-tech flex flex-wrap items-center justify-between gap-2 rounded bg-[#0c0f14] px-2.5 py-1.5 text-[10px] text-[#cbd5e1]"
                          >
                            <span>
                              #{attempt.attemptNo} · {attempt.status} · fence={attempt.fenceToken} ·
                              worker={attempt.workerId}
                            </span>
                            <span className="text-[#94a3b8]">
                              {attempt.durationMs !== null ? `${attempt.durationMs}ms` : 'active'}
                              {attempt.errorCode ? ` · ${attempt.errorCode}` : ''}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Ordered Execution Events ({events.length})</CardTitle>
                <CardDescription>
                  Cursor-paginated durable event log (SSE-ready sequence contract).
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-1.5">
                {events.map((evt) => (
                  <div
                    key={evt.id}
                    className="font-mono-tech flex flex-wrap items-start justify-between gap-2 rounded border border-[#263042] bg-[#0c0f14] px-3 py-2 text-[11px] overflow-x-auto"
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
                ))}
              </CardContent>
            </Card>
          </div>
        )}
      </div>
    </AppShell>
  );
}
