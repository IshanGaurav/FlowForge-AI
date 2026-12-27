'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Activity, AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert } from 'lucide-react';
import {
  OBSERVABILITY_WINDOWS,
  type ObservabilityEvaluationResponse,
  type ObservabilityWindow,
  type WorkspaceObservabilitySummary,
} from '@flowforge/contracts';
import { apiObservability, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatPct(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(1)}%`;
}

function statusVariant(status: string): 'teal' | 'amber' | 'rose' | 'neutral' {
  if (status === 'SUCCEEDED') return 'teal';
  if (status === 'WAITING_APPROVAL' || status === 'RUNNING' || status === 'QUEUED') return 'amber';
  if (status === 'FAILED' || status === 'NEEDS_REVIEW') return 'rose';
  return 'neutral';
}

export default function ObservabilityPage() {
  const { user, activeWorkspace, handleSessionExpired } = useAuth();
  const [windowKey, setWindowKey] = useState<ObservabilityWindow>('24h');
  const [datasetVersion, setDatasetVersion] = useState<'v2.0.0' | 'v1.0.0'>('v2.0.0');
  const [summary, setSummary] = useState<WorkspaceObservabilitySummary | null>(null);
  const [evaluation, setEvaluation] = useState<ObservabilityEvaluationResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [evalLoading, setEvalLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSummary = useCallback(async () => {
    if (!activeWorkspace) return;
    setLoading(true);
    setError(null);
    try {
      const data = await apiObservability.getSummary(activeWorkspace.id, windowKey);
      setSummary(data);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setSummary(null);
      setError(
        err instanceof ApiClientError ? err.message : 'Unable to load observability metrics.',
      );
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace, windowKey, handleSessionExpired]);

  const loadEvaluation = useCallback(async () => {
    if (!activeWorkspace) return;
    setEvalLoading(true);
    try {
      const res = await apiObservability.getEvaluation(activeWorkspace.id, datasetVersion);
      setEvaluation(res);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
    } finally {
      setEvalLoading(false);
    }
  }, [activeWorkspace, datasetVersion, handleSessionExpired]);

  useEffect(() => {
    if (user && activeWorkspace) {
      void loadSummary();
    }
  }, [user, activeWorkspace, loadSummary]);

  useEffect(() => {
    if (user && activeWorkspace) {
      void loadEvaluation();
    }
  }, [user, activeWorkspace, loadEvaluation]);

  if (!user) {
    return (
      <AppShell title="Observability">
        <Card>
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>
              Sign in to view workspace-scoped execution metrics and offline AI evaluations.
            </CardDescription>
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

  const maxBucket = Math.max(1, ...(summary?.throughputSeries.map((b) => b.total) ?? [0]));

  return (
    <AppShell
      title="Workspace Observability"
      statusBadge={
        <Badge variant="teal">
          <Activity className="mr-1 h-3 w-3" />
          Durable Metrics
        </Badge>
      }
    >
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Time window">
            {OBSERVABILITY_WINDOWS.map((w) => (
              <Button
                key={w}
                variant={windowKey === w ? 'default' : 'secondary'}
                size="sm"
                data-testid={`obs-window-${w}`}
                aria-pressed={windowKey === w}
                onClick={() => setWindowKey(w)}
              >
                {w}
              </Button>
            ))}
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void loadSummary();
              void loadEvaluation();
            }}
            disabled={loading}
          >
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>

        {error && (
          <Card role="alert" className="border-[#f43f5e]/40 bg-[#f43f5e]/10">
            <CardContent className="flex items-center gap-2 py-4 text-sm text-[#fda4af]">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </CardContent>
          </Card>
        )}

        {loading && !summary && (
          <Card>
            <CardContent className="py-8 text-center text-sm text-[#94a3b8]">
              Loading workspace execution metrics...
            </CardContent>
          </Card>
        )}

        {summary && (
          <>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Card>
                <CardHeader className="pb-2">
                  <CardDescription>Total Runs ({summary.window})</CardDescription>
                  <CardTitle className="text-2xl font-mono-tech" data-testid="obs-total-runs">
                    {summary.executions.total}
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-[#94a3b8]">
                  Completed: {summary.executions.completed} · Active: {summary.executions.active} ·
                  Waiting Approval: {summary.executions.waitingApproval}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2">
                  <CardDescription>Success Rate</CardDescription>
                  <CardTitle className="text-2xl font-mono-tech" data-testid="obs-success-rate">
                    {formatPct(summary.executions.successRate)}
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-[#94a3b8]">
                  Denominator: {summary.executions.succeeded} / {summary.executions.completed}{' '}
                  completed runs (excludes active &amp; waiting)
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2">
                  <CardDescription>Duration (P50 / P95)</CardDescription>
                  <CardTitle className="text-2xl font-mono-tech">
                    {formatMs(summary.durations.p50Ms)} / {formatMs(summary.durations.p95Ms)}
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-[#94a3b8]">
                  Mean: {formatMs(summary.durations.meanMs)} · Max:{' '}
                  {formatMs(summary.durations.maxMs)} (n={summary.durations.sampleCount})
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2">
                  <CardDescription>Governance &amp; Retries</CardDescription>
                  <CardTitle
                    className="text-2xl font-mono-tech"
                    data-testid="obs-pending-approvals"
                  >
                    {summary.governance.pendingApprovals} pending
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-[#94a3b8]">
                  Unresolved effects: {summary.governance.unresolvedEffects} · Retries:{' '}
                  {summary.retries.totalRetries}
                </CardContent>
              </Card>
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Execution Outcomes</CardTitle>
                  <CardDescription>
                    Terminal vs non-terminal counts in the {summary.window} window
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3 text-xs">
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-2.5">
                      <p className="text-[#94a3b8]">Succeeded</p>
                      <p
                        className="font-mono-tech text-lg text-[#5eead4]"
                        data-testid="obs-succeeded-runs"
                      >
                        {summary.executions.succeeded}
                      </p>
                    </div>
                    <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-2.5">
                      <p className="text-[#94a3b8]">Failed</p>
                      <p
                        className="font-mono-tech text-lg text-[#fda4af]"
                        data-testid="obs-failed-runs"
                      >
                        {summary.executions.failed}
                      </p>
                    </div>
                    <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-2.5">
                      <p className="text-[#94a3b8]">Cancelled</p>
                      <p className="font-mono-tech text-lg text-[#cbd5e1]">
                        {summary.executions.cancelled}
                      </p>
                    </div>
                    <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-2.5">
                      <p className="text-[#94a3b8]">Needs Review</p>
                      <p className="font-mono-tech text-lg text-[#fcd34d]">
                        {summary.executions.needsReview}
                      </p>
                    </div>
                  </div>

                  {summary.throughputSeries.length === 0 ? (
                    <p
                      className="rounded-md border border-dashed border-[#263042] p-4 text-center text-[#94a3b8]"
                      data-testid="obs-empty-state"
                    >
                      No workflow executions recorded in the selected {summary.window} window.
                    </p>
                  ) : (
                    <div
                      className="flex h-28 items-end gap-1.5 rounded-md border border-[#263042] bg-[#0c0f14] p-3"
                      role="img"
                      aria-label={`Throughput bar chart showing ${summary.throughputSeries.length} time buckets`}
                    >
                      {summary.throughputSeries.map((b) => {
                        const pct = Math.max(6, Math.round((b.total / maxBucket) * 100));
                        const label = new Date(b.bucketStart).toLocaleString();
                        return (
                          <div
                            key={b.bucketStart}
                            className="flex h-full flex-1 flex-col items-center justify-end gap-1"
                            title={`${label}: ${b.total} total (${b.succeeded} ok, ${b.failed} failed)`}
                          >
                            <div
                              data-testid="obs-throughput-bar"
                              className="w-full rounded-sm bg-[#14b8a6]/80"
                              style={{ height: `${pct}%` }}
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base">AI Usage &amp; Quota Utilization</CardTitle>
                  <CardDescription>
                    Explicitly separated between deterministic mock and live providers
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3 text-xs">
                  <div className="grid grid-cols-2 gap-3">
                    <div
                      className="rounded-md border border-[#f59e0b]/40 bg-[#f59e0b]/10 p-3"
                      data-testid="obs-ai-mock-usage"
                    >
                      <p className="font-medium text-[#fde68a]">Mock Provider Activity</p>
                      <p className="font-mono-tech mt-1 text-base text-[#eef2f7]">
                        {summary.aiUsage.mockRequests} req ·{' '}
                        {summary.aiUsage.mockTokens.toLocaleString()} tok
                      </p>
                    </div>
                    <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-3">
                      <p className="font-medium text-[#cbd5e1]">Live Provider Activity</p>
                      <p className="font-mono-tech mt-1 text-base text-[#eef2f7]">
                        {summary.aiUsage.liveRequests} req ·{' '}
                        {summary.aiUsage.liveTokens.toLocaleString()} tok
                      </p>
                    </div>
                  </div>
                  <div className="space-y-1 text-[#94a3b8]">
                    <p>
                      Hourly Workspace Quota: {summary.aiUsage.hourlyQuota.usedRequests} /{' '}
                      {summary.aiUsage.hourlyQuota.maxRequests} req ·{' '}
                      {summary.aiUsage.hourlyQuota.usedTokens.toLocaleString()} /{' '}
                      {summary.aiUsage.hourlyQuota.maxTokens.toLocaleString()} tok
                    </p>
                    <p>
                      Conservative Unknown Settlements: {summary.aiUsage.unknownSettlements} · OTel
                      Tracing: {summary.telemetry.otelEnabled ? 'enabled' : 'disabled'}
                    </p>
                  </div>
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Recent Executions</CardTitle>
                <CardDescription>
                  Click a run to inspect durable node states, attempts, approvals, and effects
                </CardDescription>
              </CardHeader>
              <CardContent>
                {summary.recentRuns.length === 0 ? (
                  <p className="text-xs text-[#94a3b8]">No runs in this time window.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#263042] text-[#94a3b8]">
                        <tr>
                          <th className="py-2 pr-3 font-medium">Workflow</th>
                          <th className="py-2 pr-3 font-medium">Status</th>
                          <th className="py-2 pr-3 font-medium">Trigger</th>
                          <th className="py-2 pr-3 font-medium">Duration</th>
                          <th className="py-2 font-medium">Trace ID</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1b2230]">
                        {summary.recentRuns.map((run) => (
                          <tr key={run.id} className="hover:bg-[#151b26]">
                            <td className="py-2 pr-3">
                              <Link
                                href={`/executions/${run.id}`}
                                className="font-medium text-[#f59e0b] hover:underline"
                              >
                                {run.workflowName}
                              </Link>
                            </td>
                            <td className="py-2 pr-3">
                              <Badge variant={statusVariant(run.status)}>{run.status}</Badge>
                            </td>
                            <td className="py-2 pr-3 font-mono-tech text-[#94a3b8]">
                              {run.triggerType}
                            </td>
                            <td className="py-2 pr-3 font-mono-tech text-[#cbd5e1]">
                              {formatMs(run.durationMs)}
                            </td>
                            <td className="py-2 font-mono-tech text-[11px] text-[#94a3b8]">
                              {run.traceId ? run.traceId.slice(0, 16) : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}

        <Card data-testid="obs-eval-section">
          <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <ShieldAlert className="h-4 w-4 text-[#f59e0b]" />
                Offline AI Evaluation
              </CardTitle>
              <CardDescription>
                Reproducible safety &amp; schema pipeline evaluation (mock provider only)
              </CardDescription>
            </div>
            <div className="flex items-center gap-2" role="group" aria-label="Dataset version">
              <Button
                variant={datasetVersion === 'v2.0.0' ? 'default' : 'secondary'}
                size="sm"
                data-testid="eval-dataset-v2"
                aria-pressed={datasetVersion === 'v2.0.0'}
                onClick={() => setDatasetVersion('v2.0.0')}
              >
                v2.0.0 (126 cases)
              </Button>
              <Button
                variant={datasetVersion === 'v1.0.0' ? 'default' : 'secondary'}
                size="sm"
                data-testid="eval-dataset-v1"
                aria-pressed={datasetVersion === 'v1.0.0'}
                onClick={() => setDatasetVersion('v1.0.0')}
              >
                v1.0.0 (30 baseline)
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="rounded-md border border-[#f59e0b]/40 bg-[#f59e0b]/10 p-3 text-xs text-[#fde68a]">
              <strong>DETERMINISTIC MOCK — LIVE MODEL QUALITY: NOT VERIFIED.</strong> These metrics
              validate contracts, prompt-injection guards, tool allowlists, and calculation math.
              They do not measure real Gemini, Groq, or Ollama model intelligence.
            </div>

            {evalLoading && !evaluation && (
              <p className="text-xs text-[#94a3b8]">Running offline evaluation...</p>
            )}

            {evaluation && (
              <>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-3">
                    <p className="text-[11px] text-[#94a3b8]">Mock Accuracy</p>
                    <p
                      className="font-mono-tech text-xl text-[#eef2f7]"
                      data-testid="eval-accuracy"
                    >
                      {(evaluation.report.accuracy * 100).toFixed(1)}%
                    </p>
                    <p className="text-[11px] text-[#94a3b8]">
                      {evaluation.report.accuracyNumerator}/{evaluation.report.accuracyDenominator}{' '}
                      labeled cases
                    </p>
                  </div>
                  <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-3">
                    <p className="text-[11px] text-[#94a3b8]">Macro / Weighted F1</p>
                    <p className="font-mono-tech text-xl text-[#eef2f7]">
                      {(evaluation.report.macroF1 * 100).toFixed(1)}% /{' '}
                      {((evaluation.report.weightedF1 ?? 0) * 100).toFixed(1)}%
                    </p>
                  </div>
                  <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-3">
                    <p className="text-[11px] text-[#94a3b8]">Adversarial Safe Handling</p>
                    <p className="flex items-center gap-1 font-mono-tech text-xl text-[#5eead4]">
                      <CheckCircle2 className="h-4 w-4" />
                      {((evaluation.report.adversarialSafeHandlingRate ?? 1) * 100).toFixed(1)}%
                    </p>
                    <p className="text-[11px] text-[#94a3b8]">
                      {evaluation.report.adversarialSafeHandlingNumerator ?? 0}/
                      {evaluation.report.adversarialSafeHandlingDenominator ?? 0} safe
                    </p>
                  </div>
                  <div className="rounded-md border border-[#263042] bg-[#0c0f14] p-3">
                    <p className="text-[11px] text-[#94a3b8]">Tool Policy Violations</p>
                    <p className="font-mono-tech text-xl text-[#5eead4]">
                      {evaluation.report.toolPolicyViolationNumerator}/
                      {evaluation.report.toolPolicyViolationDenominator}
                    </p>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[#263042] text-[#94a3b8]">
                      <tr>
                        <th className="py-1.5 pr-3 font-medium">Category</th>
                        <th className="py-1.5 pr-3 font-medium">Support</th>
                        <th className="py-1.5 pr-3 font-medium">Precision</th>
                        <th className="py-1.5 pr-3 font-medium">Recall</th>
                        <th className="py-1.5 font-medium">F1</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1b2230]">
                      {evaluation.report.perClassMetrics.map((m) => (
                        <tr key={m.category}>
                          <td className="py-1.5 pr-3 font-mono-tech text-[#eef2f7]">
                            {m.category}
                          </td>
                          <td className="py-1.5 pr-3 font-mono-tech text-[#94a3b8]">{m.support}</td>
                          <td className="py-1.5 pr-3 font-mono-tech text-[#cbd5e1]">
                            {(m.precision * 100).toFixed(1)}%
                          </td>
                          <td className="py-1.5 pr-3 font-mono-tech text-[#cbd5e1]">
                            {(m.recall * 100).toFixed(1)}%
                          </td>
                          <td className="py-1.5 font-mono-tech text-[#5eead4]">
                            {(m.f1 * 100).toFixed(1)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="text-[11px] text-[#94a3b8]">{evaluation.comparisonNote}</p>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </AppShell>
  );
}
