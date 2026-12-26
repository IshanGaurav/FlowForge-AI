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
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';

interface BackendStatusDashboardProps {
  onStatusChange?: (status: 'checking' | 'ready' | 'degraded' | 'offline') => void;
}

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
    <section aria-label="Infrastructure health" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[#eef2f7]">Infrastructure Health</h2>
          <p className="text-xs text-[#94a3b8]">
            Live liveness and readiness probes against the API, PostgreSQL, and Valkey.
          </p>
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={() => void loadHealth(true)}
          disabled={isLoading || isRefreshing}
          aria-label="Refresh backend connection status"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          {isRefreshing ? 'Checking...' : 'Re-check'}
        </Button>
      </div>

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
                .
              </p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={() => void loadHealth(true)}>
            Retry
          </Button>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-[#94a3b8]">API Liveness</CardTitle>
            <Server className="h-3.5 w-3.5 text-[#64748b]" />
          </CardHeader>
          <CardContent className="space-y-1">
            {isLoading ? (
              <Skeleton className="h-5 w-24" />
            ) : snapshot?.live.ok ? (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[#5eead4]">
                <CheckCircle2 className="h-4 w-4 text-[#14b8a6]" />
                Operational
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[#fda4af]">
                <XCircle className="h-4 w-4 text-[#f43f5e]" />
                Unreachable
              </div>
            )}
            <p className="font-mono-tech text-[11px] text-[#64748b]">
              Uptime: {snapshot?.live.data ? formatUptime(snapshot.live.data.uptimeSeconds) : '—'}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-[#94a3b8]">API Readiness</CardTitle>
            <Activity className="h-3.5 w-3.5 text-[#64748b]" />
          </CardHeader>
          <CardContent className="space-y-1">
            {isLoading ? (
              <Skeleton className="h-5 w-20" />
            ) : snapshot?.ready.ok ? (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[#5eead4]">
                <CheckCircle2 className="h-4 w-4 text-[#14b8a6]" />
                Ready
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[#fda4af]">
                <XCircle className="h-4 w-4 text-[#f43f5e]" />
                Unavailable
              </div>
            )}
            <p className="font-mono-tech text-[11px] text-[#64748b]">
              HTTP {snapshot?.ready.httpStatus || 'ERR'} · v{snapshot?.ready.data?.version ?? '—'}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-[#94a3b8]">PostgreSQL</CardTitle>
            <Database className="h-3.5 w-3.5 text-[#64748b]" />
          </CardHeader>
          <CardContent className="space-y-1">
            {isLoading ? (
              <Skeleton className="h-5 w-24" />
            ) : postgresHealth?.status === 'up' ? (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[#5eead4]">
                <CheckCircle2 className="h-4 w-4 text-[#14b8a6]" />
                Connected
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[#fda4af]">
                <XCircle className="h-4 w-4 text-[#f43f5e]" />
                Disconnected
              </div>
            )}
            <p className="font-mono-tech text-[11px] text-[#64748b]">
              {postgresHealth?.latencyMs !== undefined ? `${postgresHealth.latencyMs} ms` : '—'} ·
              Source of truth
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-[#94a3b8]">Valkey Queue</CardTitle>
            <Layers className="h-3.5 w-3.5 text-[#64748b]" />
          </CardHeader>
          <CardContent className="space-y-1">
            {isLoading ? (
              <Skeleton className="h-5 w-24" />
            ) : valkeyHealth?.status === 'up' ? (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[#5eead4]">
                <CheckCircle2 className="h-4 w-4 text-[#14b8a6]" />
                Connected
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[#fda4af]">
                <XCircle className="h-4 w-4 text-[#f43f5e]" />
                Disconnected
              </div>
            )}
            <p className="font-mono-tech text-[11px] text-[#64748b]">
              {valkeyHealth?.latencyMs !== undefined ? `${valkeyHealth.latencyMs} ms` : '—'} ·
              BullMQ transport
            </p>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
