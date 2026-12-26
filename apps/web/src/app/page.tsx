'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  PlayCircle,
  Plus,
  Rocket,
  XCircle,
} from 'lucide-react';
import type { WorkflowRunStatus, WorkspaceDashboardSummary } from '@flowforge/contracts';
import { apiWorkspaces } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { BackendStatusDashboard } from '@/components/backend-status-dashboard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';

function statusBadgeVariant(status: WorkflowRunStatus): 'teal' | 'amber' | 'rose' | 'neutral' {
  if (status === 'SUCCEEDED') return 'teal';
  if (status === 'FAILED' || status === 'NEEDS_REVIEW') return 'rose';
  if (status === 'CANCELLED') return 'neutral';
  return 'amber';
}

export default function HomePage() {
  const { user, activeWorkspace, can } = useAuth();
  const [apiStatus, setApiStatus] = useState<'checking' | 'ready' | 'degraded' | 'offline'>(
    'checking',
  );
  const [summary, setSummary] = useState<WorkspaceDashboardSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  useEffect(() => {
    if (!user || !activeWorkspace) {
      setSummary(null);
      setSummaryError(null);
      return;
    }

    let cancelled = false;
    setSummaryError(null);
    void apiWorkspaces
      .dashboard(activeWorkspace.id)
      .then((data) => {
        if (!cancelled) setSummary(data);
      })
      .catch(() => {
        if (!cancelled) {
          setSummary(null);
          setSummaryError('Unable to load workspace summary metrics.');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [user, activeWorkspace]);

  const statusBadge = (() => {
    switch (apiStatus) {
      case 'ready':
        return <Badge variant="teal">API Ready</Badge>;
      case 'degraded':
        return <Badge variant="amber">API Degraded</Badge>;
      case 'offline':
        return <Badge variant="rose">API Offline</Badge>;
      default:
        return <Badge variant="neutral">Checking API</Badge>;
    }
  })();

  return (
    <AppShell
      title={user ? `Dashboard · ${activeWorkspace?.name ?? 'Workspace'}` : 'FlowForge AI'}
      statusBadge={statusBadge}
    >
      <div className="space-y-8">
        {user && activeWorkspace ? (
          <>
            <section className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="space-y-1">
                <h2 className="text-2xl font-semibold tracking-tight text-[#eef2f7]">
                  {activeWorkspace.name}
                </h2>
                <p className="font-mono-tech text-xs text-[#94a3b8]">
                  Role: {activeWorkspace.role} · Slug: {activeWorkspace.slug}
                  {summary ? ` · ${summary.memberCount} member(s)` : ''}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {can('workflows:write') && (
                  <Link href="/workflows">
                    <Button size="sm">
                      <Plus className="h-3.5 w-3.5" />
                      New Workflow
                    </Button>
                  </Link>
                )}
                <Link href="/executions">
                  <Button variant="secondary" size="sm">
                    <PlayCircle className="h-3.5 w-3.5" />
                    All Executions
                  </Button>
                </Link>
              </div>
            </section>

            {summaryError && (
              <div
                role="alert"
                className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-4 py-2.5 text-xs text-[#fecdd3]"
              >
                {summaryError}
              </div>
            )}

            <section
              aria-label="Workspace metrics"
              className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5"
            >
              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-xs font-medium text-[#94a3b8]">Workflows</CardTitle>
                  <GitBranch className="h-4 w-4 text-[#94a3b8]" />
                </CardHeader>
                <CardContent>
                  <p className="text-2xl font-semibold text-[#eef2f7]">
                    {summary ? summary.workflowCount : '—'}
                  </p>
                  <p className="text-[11px] text-[#64748b]">Active drafts &amp; published</p>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-xs font-medium text-[#94a3b8]">Published</CardTitle>
                  <Rocket className="h-4 w-4 text-[#f59e0b]" />
                </CardHeader>
                <CardContent>
                  <p className="text-2xl font-semibold text-[#eef2f7]">
                    {summary ? summary.publishedWorkflowCount : '—'}
                  </p>
                  <p className="text-[11px] text-[#64748b]">Immutable active versions</p>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-xs font-medium text-[#94a3b8]">Active Runs</CardTitle>
                  <Activity className="h-4 w-4 text-[#f59e0b]" />
                </CardHeader>
                <CardContent>
                  <p className="text-2xl font-semibold text-[#fbbf24]">
                    {summary ? summary.runCounts.active : '—'}
                  </p>
                  <p className="text-[11px] text-[#64748b]">Queued or running</p>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-xs font-medium text-[#94a3b8]">Succeeded</CardTitle>
                  <CheckCircle2 className="h-4 w-4 text-[#14b8a6]" />
                </CardHeader>
                <CardContent>
                  <p className="text-2xl font-semibold text-[#5eead4]">
                    {summary ? summary.runCounts.succeeded : '—'}
                  </p>
                  <p className="text-[11px] text-[#64748b]">Completed cleanly</p>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-xs font-medium text-[#94a3b8]">Failed</CardTitle>
                  <XCircle className="h-4 w-4 text-[#f43f5e]" />
                </CardHeader>
                <CardContent>
                  <p className="text-2xl font-semibold text-[#fda4af]">
                    {summary ? summary.runCounts.failed : '—'}
                  </p>
                  <p className="text-[11px] text-[#64748b]">
                    {summary ? `${summary.runCounts.total} total run(s)` : 'All-time DB count'}
                  </p>
                </CardContent>
              </Card>
            </section>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between space-y-0">
                <div>
                  <CardTitle>Recent Execution Activity</CardTitle>
                  <CardDescription>
                    Latest 5 durable workflow runs for {activeWorkspace.name}.
                  </CardDescription>
                </div>
                <Link href="/executions">
                  <Button variant="ghost" size="sm">
                    View all
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Button>
                </Link>
              </CardHeader>
              <CardContent>
                {!summary ? (
                  <p className="text-xs text-[#94a3b8]">Loading recent activity...</p>
                ) : summary.recentRuns.length === 0 ? (
                  <div className="rounded-md border border-dashed border-[#263042] px-4 py-6 text-center text-xs text-[#94a3b8]">
                    No workflow runs yet. Open a published workflow in the studio to run it.
                  </div>
                ) : (
                  <div className="divide-y divide-[#263042] rounded-md border border-[#263042] bg-[#121720]">
                    {summary.recentRuns.map((run) => (
                      <Link
                        key={run.id}
                        href={`/executions/${run.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs transition-colors hover:bg-[#151b26]"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-medium text-[#eef2f7]">{run.workflowName}</p>
                          <p className="font-mono-tech text-[10px] text-[#64748b]">
                            {run.id.slice(0, 8)} · v{run.workflowVersionNumber} ·{' '}
                            {new Date(run.createdAt).toLocaleString()}
                          </p>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="font-mono-tech text-[11px] text-[#94a3b8]">
                            {run.durationMs !== null ? `${run.durationMs} ms` : '—'}
                          </span>
                          <Badge variant={statusBadgeVariant(run.status)}>{run.status}</Badge>
                        </div>
                      </Link>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>Welcome to FlowForge AI</CardTitle>
              <CardDescription>
                Sign in or create a local account to build workflows in the visual DAG studio,
                publish immutable versions, and inspect live execution streams.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-3">
              <Link href="/login">
                <Button>Sign in</Button>
              </Link>
              <Link href="/register">
                <Button variant="secondary">Create account</Button>
              </Link>
            </CardContent>
          </Card>
        )}

        <Separator />
        <BackendStatusDashboard onStatusChange={setApiStatus} />
      </div>
    </AppShell>
  );
}
