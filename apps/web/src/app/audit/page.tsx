'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { RefreshCw, ScrollText } from 'lucide-react';
import type { AuditEventItem } from '@flowforge/contracts';
import { apiAudit, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

function AuditPageInner() {
  const searchParams = useSearchParams();
  const { user, activeWorkspace, can, handleSessionExpired } = useAuth();
  const [events, setEvents] = useState<AuditEventItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [actionFilter, setActionFilter] = useState('');
  const [runIdFilter, setRunIdFilter] = useState(searchParams.get('runId') ?? '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canRead = can('audit:read');

  const fetchEvents = useCallback(
    async (cursor?: string, append = false) => {
      if (!activeWorkspace || !canRead) return;
      setLoading(true);
      setError(null);
      try {
        const res = await apiAudit.list(activeWorkspace.id, {
          action: actionFilter.trim() || undefined,
          runId: runIdFilter.trim() || undefined,
          cursor,
          limit: 50,
        });
        setEvents((prev) => (append ? [...prev, ...res.events] : res.events));
        setNextCursor(res.pagination.nextCursor);
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 401) {
          handleSessionExpired();
          return;
        }
        setError(err instanceof ApiClientError ? err.message : 'Failed to load audit events.');
      } finally {
        setLoading(false);
      }
    },
    [activeWorkspace, canRead, actionFilter, runIdFilter, handleSessionExpired],
  );

  useEffect(() => {
    if (user && activeWorkspace && canRead) {
      void fetchEvents(undefined, false);
    }
  }, [user, activeWorkspace, canRead, fetchEvents]);

  if (!user) {
    return (
      <AppShell title="Audit Log">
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

  if (!canRead) {
    return (
      <AppShell title="Audit Log">
        <Card>
          <CardHeader>
            <CardTitle>Owner Access Required</CardTitle>
            <CardDescription>
              The workspace audit trail requires the <code>audit:read</code> permission (OWNER role
              only).
            </CardDescription>
          </CardHeader>
        </Card>
      </AppShell>
    );
  }

  return (
    <AppShell
      title="Workspace Audit Trail"
      statusBadge={
        <Badge variant="teal">
          <ScrollText className="mr-1 h-3 w-3" />
          Append-Only
        </Badge>
      }
    >
      <div className="space-y-4">
        <Card>
          <CardContent className="grid gap-3 pt-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <div className="space-y-1">
              <Label htmlFor="audit-action-filter">Action</Label>
              <Input
                id="audit-action-filter"
                value={actionFilter}
                onChange={(e) => setActionFilter(e.target.value)}
                placeholder="e.g. approval.approved"
                className="h-9 text-xs font-mono-tech"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="audit-run-filter">Run ID</Label>
              <Input
                id="audit-run-filter"
                value={runIdFilter}
                onChange={(e) => setRunIdFilter(e.target.value)}
                placeholder="Filter by workflow run UUID"
                className="h-9 text-xs font-mono-tech"
              />
            </div>
            <Button
              variant="secondary"
              disabled={loading}
              onClick={() => void fetchEvents(undefined, false)}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </CardContent>
        </Card>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-4 py-3 text-sm text-[#fecdd3]"
          >
            {error}
          </div>
        )}

        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Events ({events.length})</CardTitle>
            <CardDescription className="text-xs">
              Sanitized governance events (never stores passwords, API keys, session tokens, or
              authorization headers).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {loading && events.length === 0 ? (
              <p className="text-xs text-[#94a3b8]">Loading audit events...</p>
            ) : events.length === 0 ? (
              <p className="text-xs text-[#64748b]">No audit events match the active filters.</p>
            ) : (
              events.map((evt) => (
                <div
                  key={evt.id}
                  data-testid={`audit-event-${evt.action}`}
                  className="rounded-md border border-[#263042] bg-[#0c0f14] p-3 text-xs space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono-tech font-semibold text-[#f59e0b]">
                        {evt.action}
                      </span>
                      <Badge variant="neutral">{evt.resourceType}</Badge>
                    </div>
                    <span className="font-mono-tech text-[10px] text-[#64748b]">
                      {new Date(evt.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <p className="font-mono-tech text-[10px] text-[#94a3b8] break-all">
                    actor={evt.actorEmail ?? evt.actorUserId ?? 'system'} · resource=
                    {evt.resourceId}
                  </p>
                  {Object.keys(evt.metadata).length > 0 && (
                    <pre className="font-mono-tech max-h-24 overflow-auto text-[10px] text-[#cbd5e1] whitespace-pre-wrap break-all">
                      {JSON.stringify(evt.metadata)}
                    </pre>
                  )}
                </div>
              ))
            )}
            {nextCursor && (
              <Button
                variant="ghost"
                size="sm"
                className="w-full"
                disabled={loading}
                onClick={() => void fetchEvents(nextCursor, true)}
              >
                Load more
              </Button>
            )}
          </CardContent>
        </Card>
      </div>
    </AppShell>
  );
}

export default function AuditPage() {
  return (
    <Suspense
      fallback={
        <AppShell title="Audit Log">
          <p className="text-xs text-[#94a3b8]">Loading audit log...</p>
        </AppShell>
      }
    >
      <AuditPageInner />
    </Suspense>
  );
}
