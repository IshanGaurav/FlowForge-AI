'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, GitBranch, ShieldCheck, Users } from 'lucide-react';
import type { WorkspaceDetail } from '@flowforge/contracts';
import { apiWorkspaces } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { BackendStatusDashboard } from '@/components/backend-status-dashboard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export default function HomePage() {
  const { user, activeWorkspace, can } = useAuth();
  const [apiStatus, setApiStatus] = useState<'checking' | 'ready' | 'degraded' | 'offline'>(
    'checking',
  );
  const [workspaceDetail, setWorkspaceDetail] = useState<WorkspaceDetail | null>(null);

  useEffect(() => {
    if (!user || !activeWorkspace) {
      setWorkspaceDetail(null);
      return;
    }

    let cancelled = false;
    void apiWorkspaces
      .get(activeWorkspace.id)
      .then((detail) => {
        if (!cancelled) {
          setWorkspaceDetail(detail);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setWorkspaceDetail(null);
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
      title={user ? `Dashboard · ${activeWorkspace?.name ?? 'Workspace'}` : 'System Dashboard'}
      statusBadge={statusBadge}
    >
      <div className="space-y-8">
        {user && activeWorkspace ? (
          <section className="grid gap-4 md:grid-cols-3">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle>Active Workspace</CardTitle>
                <ShieldCheck className="h-4 w-4 text-[#f59e0b]" />
              </CardHeader>
              <CardContent className="space-y-2">
                <p className="text-lg font-semibold text-[#eef2f7]">{activeWorkspace.name}</p>
                <p className="font-mono-tech text-xs text-[#94a3b8]">
                  Role: {activeWorkspace.role} · Slug: {activeWorkspace.slug}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle>Workflows</CardTitle>
                <GitBranch className="h-4 w-4 text-[#14b8a6]" />
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-2xl font-semibold text-[#eef2f7]">
                  {workspaceDetail ? workspaceDetail.workflowCount : '—'}
                </p>
                <Link href="/workflows">
                  <Button variant="secondary" size="sm">
                    Open Workflows
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Button>
                </Link>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle>Members</CardTitle>
                <Users className="h-4 w-4 text-[#94a3b8]" />
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-2xl font-semibold text-[#eef2f7]">
                  {workspaceDetail ? workspaceDetail.memberCount : '—'}
                </p>
                {can('members:read') ? (
                  <Link href="/members">
                    <Button variant="secondary" size="sm">
                      Manage Members
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  </Link>
                ) : (
                  <p className="text-xs text-[#94a3b8]">Member management requires OWNER role.</p>
                )}
              </CardContent>
            </Card>
          </section>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>Welcome to FlowForge AI</CardTitle>
              <CardDescription>
                Sign in or create a local account to manage multi-tenant workspaces, RBAC roles,
                workflow drafts, DAG validation, and immutable published versions.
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

        <BackendStatusDashboard onStatusChange={setApiStatus} />
      </div>
    </AppShell>
  );
}
