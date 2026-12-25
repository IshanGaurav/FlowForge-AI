'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  Layers,
  RefreshCw,
  Server,
  XCircle,
} from 'lucide-react';
import { fetchBackendHealthSnapshot, type BackendHealthSnapshot } from '@/lib/api-client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';

interface BackendStatusDashboardProps {
  onStatusChange?: (status: 'checking' | 'ready' | 'degraded' | 'offline') => void;
}

const IMPLEMENTED_MODULES = [
  { name: 'Monorepo & Strict TS', detail: 'pnpm workspace with enforced web/server boundary' },
  { name: '@flowforge/contracts', detail: 'Zod schemas for API, health, IDs, enums, env' },
  {
    name: '@flowforge/database',
    detail: 'PostgreSQL 17 + Prisma 7 (User, Session, Workspace, Membership)',
  },
  { name: '@flowforge/api', detail: 'NestJS API, Swagger, CORS, correlation IDs, health probes' },
  { name: '@flowforge/worker', detail: 'BullMQ 6 + Valkey 8 smoke-test job pipeline' },
  { name: '@flowforge/scheduler', detail: 'Independent process with DB/Valkey checks & shutdown' },
] as const;

const PLANNED_MODULES = [
  {
    name: 'Authentication & RBAC',
    phase: 'Phase 3',
    detail: 'Argon2id, opaque sessions, CSRF, workspace guards',
  },
  {
    name: 'DAG Engine & Outbox',
    phase: 'Phase 4',
    detail: 'Kahn validation, conditional fork/join, leasing/fencing',
  },
  {
    name: 'Visual Workflow Editor',
    phase: 'Phase 5',
    detail: 'Interactive React Flow canvas & version publishing',
  },
  {
    name: 'Connectors & Triggers',
    phase: 'Phase 6',
    detail: 'GitHub webhooks, Slack, allowlisted HTTP',
  },
  {
    name: 'AI Agent & MCP Runtime',
    phase: 'Phase 7',
    detail: 'Bounded agent loop, free/local adapters, quotas',
  },
  {
    name: 'Approvals & Observability',
    phase: 'Phase 8+',
    detail: 'Human approval ledger, SSE timeline, eval suite',
  },
] as const;

function formatUptime(seconds: number): string {
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs}s`;
}

export function BackendStatusDashboard({ onStatusChange }: BackendStatusDashboardProps) {
  const [snapshot, setSnapshot] = useState<BackendHealthSnapshot | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const loadHealth = useCallback(
    async (manual = false) => {
      if (manual) {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      onStatusChange?.('checking');

      const next = await fetchBackendHealthSnapshot();
      setSnapshot(next);
      setIsLoading(false);
      setIsRefreshing(false);

      if (next.ready.ok && next.live.ok) {
        onStatusChange?.('ready');
      } else if (next.live.ok) {
        onStatusChange?.('degraded');
      } else {
        onStatusChange?.('offline');
      }
    },
    [onStatusChange],
  );

  useEffect(() => {
    void loadHealth(false);
  }, [loadHealth]);

  const postgresHealth = snapshot?.ready.data?.dependencies.postgres;
  const valkeyHealth = snapshot?.ready.data?.dependencies.valkey;

  const hasConnectivityFailure = snapshot !== null && (!snapshot.live.ok || !snapshot.ready.ok);

  return (
    <div className="space-y-6">
      <section className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="amber">Phase 2 Foundation</Badge>
            <Badge variant="neutral">Zero-Cost Local Stack</Badge>
          </div>
          <h2 className="text-2xl font-semibold tracking-tight text-[#eef2f7]">
            System Connectivity &amp; Foundation Shell
          </h2>
          <p className="max-w-2xl text-sm text-[#94a3b8]">
            Live operational checks against the FlowForge AI NestJS API, PostgreSQL database, and
            Valkey queue transport. Workflow metrics and execution charts are intentionally omitted
            until later phases produce real execution data.
          </p>
        </div>

        <Button
          variant="secondary"
          onClick={() => void loadHealth(true)}
          disabled={isLoading || isRefreshing}
          aria-label="Refresh backend connection status"
        >
          <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
          {isRefreshing ? 'Checking...' : 'Re-check status'}
        </Button>
      </section>

      {hasConnectivityFailure && (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-lg border border-[#f43f5e]/40 bg-[#f43f5e]/10 p-4 text-sm text-[#fecdd3] sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[#fb7185]" />
            <div className="space-y-1">
              <p className="font-medium text-[#ffe4e6]">
                {snapshot.live.ok
                  ? 'API is alive, but one or more required dependencies are unavailable.'
                  : 'Cannot connect to the FlowForge AI backend API.'}
              </p>
              <p className="text-xs text-[#fecdd3]/90">
                {snapshot.ready.errorMessage ?? snapshot.live.errorMessage} Target:{' '}
                <code className="font-mono-tech rounded bg-[#0c0f14]/60 px-1.5 py-0.5">
                  {snapshot.apiBaseUrl}
                </code>
                . Ensure Docker infrastructure (
                <code className="font-mono-tech">pnpm infra:up</code>) and the API server (
                <code className="font-mono-tech">pnpm dev</code>) are running.
              </p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={() => void loadHealth(true)}>
            Retry
          </Button>
        </div>
      )}

      <section
        aria-label="Backend health checks"
        className="grid gap-4 md:grid-cols-2 xl:grid-cols-4"
      >
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <CardTitle>API Liveness</CardTitle>
            <Server className="h-4 w-4 text-[#94a3b8]" />
          </CardHeader>
          <CardContent className="space-y-3">
            {isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-6 w-24" />
                <Skeleton className="h-4 w-full" />
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  {snapshot?.live.ok ? (
                    <>
                      <CheckCircle2 className="h-5 w-5 text-[#14b8a6]" />
                      <span className="text-lg font-semibold text-[#5eead4]">Operational</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="h-5 w-5 text-[#f43f5e]" />
                      <span className="text-lg font-semibold text-[#fda4af]">Unreachable</span>
                    </>
                  )}
                </div>
                <dl className="space-y-1 text-xs text-[#94a3b8]">
                  <div className="flex justify-between">
                    <dt>Endpoint</dt>
                    <dd className="font-mono-tech text-[#cbd5e1]">/health/live</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>HTTP Status</dt>
                    <dd className="font-mono-tech text-[#cbd5e1]">
                      {snapshot?.live.httpStatus || 'ERR'}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Uptime</dt>
                    <dd className="font-mono-tech text-[#cbd5e1]">
                      {snapshot?.live.data ? formatUptime(snapshot.live.data.uptimeSeconds) : '—'}
                    </dd>
                  </div>
                </dl>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <CardTitle>API Readiness</CardTitle>
            <Activity className="h-4 w-4 text-[#94a3b8]" />
          </CardHeader>
          <CardContent className="space-y-3">
            {isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-6 w-24" />
                <Skeleton className="h-4 w-full" />
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  {snapshot?.ready.ok ? (
                    <>
                      <CheckCircle2 className="h-5 w-5 text-[#14b8a6]" />
                      <span className="text-lg font-semibold text-[#5eead4]">Ready</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="h-5 w-5 text-[#f43f5e]" />
                      <span className="text-lg font-semibold text-[#fda4af]">Unavailable</span>
                    </>
                  )}
                </div>
                <dl className="space-y-1 text-xs text-[#94a3b8]">
                  <div className="flex justify-between">
                    <dt>Endpoint</dt>
                    <dd className="font-mono-tech text-[#cbd5e1]">/health/ready</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>HTTP Status</dt>
                    <dd className="font-mono-tech text-[#cbd5e1]">
                      {snapshot?.ready.httpStatus || 'ERR'}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Version</dt>
                    <dd className="font-mono-tech text-[#cbd5e1]">
                      {snapshot?.ready.data?.version ?? '—'}
                    </dd>
                  </div>
                </dl>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <CardTitle>PostgreSQL</CardTitle>
            <Database className="h-4 w-4 text-[#94a3b8]" />
          </CardHeader>
          <CardContent className="space-y-3">
            {isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-6 w-20" />
                <Skeleton className="h-4 w-full" />
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  {postgresHealth?.status === 'up' ? (
                    <>
                      <CheckCircle2 className="h-5 w-5 text-[#14b8a6]" />
                      <span className="text-lg font-semibold text-[#5eead4]">Connected</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="h-5 w-5 text-[#f43f5e]" />
                      <span className="text-lg font-semibold text-[#fda4af]">Disconnected</span>
                    </>
                  )}
                </div>
                <dl className="space-y-1 text-xs text-[#94a3b8]">
                  <div className="flex justify-between">
                    <dt>Role</dt>
                    <dd className="text-[#cbd5e1]">Source of truth</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Latency</dt>
                    <dd className="font-mono-tech text-[#cbd5e1]">
                      {postgresHealth?.latencyMs !== undefined
                        ? `${postgresHealth.latencyMs} ms`
                        : '—'}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Detail</dt>
                    <dd className="truncate pl-2 text-[#cbd5e1]">
                      {postgresHealth?.message ??
                        (postgresHealth?.status === 'up' ? 'SELECT 1 ok' : 'No data')}
                    </dd>
                  </div>
                </dl>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <CardTitle>Valkey Queue</CardTitle>
            <Layers className="h-4 w-4 text-[#94a3b8]" />
          </CardHeader>
          <CardContent className="space-y-3">
            {isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-6 w-20" />
                <Skeleton className="h-4 w-full" />
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  {valkeyHealth?.status === 'up' ? (
                    <>
                      <CheckCircle2 className="h-5 w-5 text-[#14b8a6]" />
                      <span className="text-lg font-semibold text-[#5eead4]">Connected</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="h-5 w-5 text-[#f43f5e]" />
                      <span className="text-lg font-semibold text-[#fda4af]">Disconnected</span>
                    </>
                  )}
                </div>
                <dl className="space-y-1 text-xs text-[#94a3b8]">
                  <div className="flex justify-between">
                    <dt>Role</dt>
                    <dd className="text-[#cbd5e1]">BullMQ transport</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Latency</dt>
                    <dd className="font-mono-tech text-[#cbd5e1]">
                      {valkeyHealth?.latencyMs !== undefined ? `${valkeyHealth.latencyMs} ms` : '—'}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Detail</dt>
                    <dd className="truncate pl-2 text-[#cbd5e1]">
                      {valkeyHealth?.message ??
                        (valkeyHealth?.status === 'up' ? 'PING ok' : 'No data')}
                    </dd>
                  </div>
                </dl>
              </>
            )}
          </CardContent>
        </Card>
      </section>

      {snapshot && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#263042] bg-[#121720] px-4 py-2.5 text-xs text-[#94a3b8]">
          <span>
            Last checked:{' '}
            <time dateTime={snapshot.checkedAt} className="font-mono-tech text-[#cbd5e1]">
              {new Date(snapshot.checkedAt).toLocaleString()}
            </time>
          </span>
          <span className="font-mono-tech">
            Correlation ID: {snapshot.ready.requestId ?? snapshot.live.requestId ?? 'unavailable'}
          </span>
        </div>
      )}

      <Separator />

      <section className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle>Phase 2 Implemented Scope</CardTitle>
              <Badge variant="teal">Foundation Active</Badge>
            </div>
            <CardDescription>
              Engineering infrastructure, contracts, persistence schema, and verification harness.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {IMPLEMENTED_MODULES.map((item) => (
              <div
                key={item.name}
                className="flex items-start justify-between gap-3 rounded-md border border-[#263042] bg-[#121720] px-3 py-2.5"
              >
                <div className="space-y-0.5">
                  <p className="font-mono-tech text-xs font-medium text-[#eef2f7]">{item.name}</p>
                  <p className="text-xs text-[#94a3b8]">{item.detail}</p>
                </div>
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#14b8a6]" />
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle>Planned Platform Roadmap</CardTitle>
              <Badge variant="neutral">Not Yet Implemented</Badge>
            </div>
            <CardDescription>
              Subsequent phases from the approved Phase 1 specification.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {PLANNED_MODULES.map((item) => (
              <div
                key={item.name}
                className="flex items-start justify-between gap-3 rounded-md border border-[#263042] bg-[#121720] px-3 py-2.5"
              >
                <div className="space-y-0.5">
                  <p className="text-xs font-medium text-[#eef2f7]">{item.name}</p>
                  <p className="text-xs text-[#94a3b8]">{item.detail}</p>
                </div>
                <Badge variant="neutral" className="shrink-0">
                  {item.phase}
                </Badge>
              </div>
            ))}
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
