'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { RefreshCw } from 'lucide-react';
import type { WorkflowRunStatus, WorkflowRunSummary } from '@flowforge/contracts';
import { apiRuns, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

function statusVariant(status: WorkflowRunStatus): 'teal' | 'amber' | 'rose' | 'neutral' {
  switch (status) {
    case 'SUCCEEDED':
      return 'teal';
    case 'RUNNING':
    case 'QUEUED':
    case 'CANCEL_REQUESTED':
    case 'WAITING_APPROVAL':
      return 'amber';
    case 'FAILED':
    case 'NEEDS_REVIEW':
      return 'rose';
    default:
      return 'neutral';
  }
}

export default function ExecutionsPage() {
  const { user, activeWorkspace, handleSessionExpired } = useAuth();
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRuns = useCallback(
    async (cursor?: string) => {
      if (!activeWorkspace) {
        setLoading(false);
        return;
      }
      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await apiRuns.list(activeWorkspace.id, {
          limit: 20,
          cursor,
          status: (statusFilter || undefined) as WorkflowRunStatus | undefined,
        });
        setRuns((prev) => (cursor ? [...prev, ...res.runs] : res.runs));
        setNextCursor(res.pagination.nextCursor);
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 401) {
          handleSessionExpired();
          return;
        }
        setError(err instanceof ApiClientError ? err.message : 'Failed to load executions.');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [activeWorkspace, statusFilter, handleSessionExpired],
  );

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  if (!user) {
    return (
      <AppShell title="Executions">
        <Card>
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>Sign in to view workspace workflow executions.</CardDescription>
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
    <AppShell title="Workflow Executions">
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-[#eef2f7]">Execution History</h2>
            <p className="text-xs text-[#94a3b8]">
              Live database-backed workflow runs for{' '}
              <span className="font-mono-tech text-[#cbd5e1]">{activeWorkspace?.name}</span>.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <select
              aria-label="Filter executions by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-9 rounded-md border border-[#263042] bg-[#0c0f14] px-2.5 text-xs text-[#eef2f7]"
            >
              <option value="">All Statuses</option>
              <option value="QUEUED">QUEUED</option>
              <option value="RUNNING">RUNNING</option>
              <option value="SUCCEEDED">SUCCEEDED</option>
              <option value="FAILED">FAILED</option>
              <option value="CANCEL_REQUESTED">CANCEL_REQUESTED</option>
              <option value="CANCELLED">CANCELLED</option>
            </select>
            <Button variant="secondary" size="sm" onClick={() => void loadRuns()}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-4 py-3 text-sm text-[#fecdd3]"
          >
            {error}
          </div>
        )}

        <Card>
          <CardContent className="p-0">
            {loading ? (
              <p className="p-6 text-sm text-[#94a3b8]">Loading executions...</p>
            ) : runs.length === 0 ? (
              <div className="p-6 text-sm text-[#94a3b8]">
                No executions recorded yet. Open a published workflow and click{' '}
                <strong>Run Active Version</strong> to trigger a durable run.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#263042] bg-[#121720] text-[#94a3b8]">
                    <tr>
                      <th className="px-4 py-3 font-medium">Workflow</th>
                      <th className="px-4 py-3 font-medium">Version</th>
                      <th className="px-4 py-3 font-medium">Status</th>
                      <th className="px-4 py-3 font-medium">Trigger</th>
                      <th className="px-4 py-3 font-medium">Duration</th>
                      <th className="px-4 py-3 font-medium">Created</th>
                      <th className="px-4 py-3 font-medium">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#263042]">
                    {runs.map((run) => (
                      <tr key={run.id} className="hover:bg-[#151b26]/70">
                        <td className="px-4 py-3 font-medium text-[#eef2f7]">
                          {run.workflowName}
                          <div className="font-mono-tech text-[10px] text-[#64748b]">
                            {run.id.slice(0, 8)}
                          </div>
                        </td>
                        <td className="font-mono-tech px-4 py-3 text-[#cbd5e1]">
                          v{run.workflowVersionNumber}
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={statusVariant(run.status)}>{run.status}</Badge>
                        </td>
                        <td className="font-mono-tech px-4 py-3 text-[#94a3b8]">
                          {run.triggerType}
                        </td>
                        <td className="font-mono-tech px-4 py-3 text-[#94a3b8]">
                          {run.durationMs !== null ? `${run.durationMs} ms` : '—'}
                        </td>
                        <td className="font-mono-tech px-4 py-3 text-[#94a3b8]">
                          {new Date(run.createdAt).toLocaleString()}
                        </td>
                        <td className="px-4 py-3">
                          <Link href={`/executions/${run.id}`}>
                            <Button variant="secondary" size="sm">
                              Inspect
                            </Button>
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        {nextCursor && (
          <div className="flex justify-center">
            <Button
              variant="secondary"
              disabled={loadingMore}
              onClick={() => void loadRuns(nextCursor)}
            >
              {loadingMore ? 'Loading...' : 'Load more'}
            </Button>
          </div>
        )}
      </div>
    </AppShell>
  );
}
