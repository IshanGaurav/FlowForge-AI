'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Activity,
  CheckSquare,
  Cpu,
  ExternalLink,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  PlayCircle,
  Plus,
  ScrollText,
  Users,
  X,
} from 'lucide-react';
import { apiWorkspaces, ApiClientError, getApiBaseUrl } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

function FlowForgeLogo() {
  return (
    <div className="flex items-center gap-2.5">
      <svg
        width="30"
        height="30"
        viewBox="0 0 32 32"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        className="shrink-0"
      >
        <rect x="2" y="2" width="28" height="28" rx="7" fill="#151B26" stroke="#344158" />
        <path
          d="M9 11H16L20 16L16 21H9"
          stroke="#F59E0B"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="9" cy="11" r="2" fill="#F59E0B" />
        <circle cx="9" cy="21" r="2" fill="#14B8A6" />
        <circle cx="22.5" cy="16" r="2.2" fill="#14B8A6" />
      </svg>
      <div className="min-w-0 leading-tight">
        <p className="truncate text-sm font-semibold tracking-tight text-[#eef2f7]">
          FlowForge <span className="text-[#f59e0b]">AI</span>
        </p>
        <p className="font-mono-tech truncate text-[10px] uppercase tracking-wider text-[#94a3b8]">
          Orchestration Lab
        </p>
      </div>
    </div>
  );
}

interface AppShellProps {
  title: string;
  children: ReactNode;
  statusBadge?: ReactNode;
  fullBleed?: boolean;
}

export function AppShell({ title, children, statusBadge, fullBleed = false }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const {
    loading,
    user,
    workspaces,
    activeWorkspace,
    csrfToken,
    sessionExpired,
    setActiveWorkspaceId,
    refreshSession,
    logout,
    can,
  } = useAuth();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [newWsError, setNewWsError] = useState<string | null>(null);
  const [creatingWs, setCreatingWs] = useState(false);

  const docsUrl = `${getApiBaseUrl()}/api/docs`;

  const handleCreateWorkspace = async (e: FormEvent) => {
    e.preventDefault();
    if (!csrfToken) return;
    setNewWsError(null);
    setCreatingWs(true);
    try {
      const created = await apiWorkspaces.create({ name: newWsName.trim() }, csrfToken);
      await refreshSession(created.id);
      setNewWsName('');
      setCreateOpen(false);
    } catch (err) {
      setNewWsError(err instanceof ApiClientError ? err.message : 'Failed to create workspace.');
    } finally {
      setCreatingWs(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    router.push('/login');
  };

  const navItems = [
    { href: '/', label: 'Dashboard', icon: LayoutDashboard, enabled: true },
    { href: '/workflows', label: 'Workflows', icon: GitBranch, enabled: true },
    { href: '/executions', label: 'Executions', icon: PlayCircle, enabled: true },
    { href: '/approvals', label: 'Approvals', icon: CheckSquare, enabled: true },
    { href: '/credentials', label: 'Credentials', icon: KeyRound, enabled: true },
    { href: '/usage', label: 'AI & Quotas', icon: Cpu, enabled: true },
    {
      href: '/audit',
      label: 'Audit Log',
      icon: ScrollText,
      enabled: can('audit:read'),
      note: can('audit:read') ? undefined : 'Owner',
    },
    {
      href: '/members',
      label: 'Members & RBAC',
      icon: Users,
      enabled: can('members:read'),
      note: can('members:read') ? undefined : 'Owner',
    },
  ];

  const plannedItems = [{ label: 'Observability', icon: Activity, phase: 'Phase 9' }];

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between">
      <div>
        <div className="flex h-16 items-center justify-between border-b border-[#263042] px-4">
          <Link href="/" className="focus:outline-none">
            <FlowForgeLogo />
          </Link>
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            onClick={() => setMobileMenuOpen(false)}
            aria-label="Close navigation menu"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {user && (
          <div className="border-b border-[#263042] p-3 space-y-2">
            <div className="flex items-center justify-between">
              <Label htmlFor="workspace-selector" className="uppercase tracking-wider text-[10px]">
                Workspace
              </Label>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#f59e0b] hover:text-[#fbbf24] cursor-pointer"
                aria-label="Create new workspace"
              >
                <Plus className="h-3 w-3" />
                New
              </button>
            </div>
            <select
              id="workspace-selector"
              value={activeWorkspace?.id ?? ''}
              onChange={(e) => setActiveWorkspaceId(e.target.value)}
              className="flex h-9 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2.5 text-xs text-[#eef2f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f59e0b]/70"
            >
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name} ({ws.role})
                </option>
              ))}
            </select>
          </div>
        )}

        <nav aria-label="Primary navigation" className="space-y-1 p-3">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
            if (!item.enabled && user) {
              return (
                <div
                  key={item.href}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-sm text-[#475569]"
                  title="Requires OWNER role"
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.note && (
                    <span className="font-mono-tech text-[10px] uppercase">{item.note}</span>
                  )}
                </div>
              );
            }
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileMenuOpen(false)}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-sm transition-colors',
                  isActive
                    ? 'bg-[#1b2230] font-medium text-[#eef2f7] ring-1 ring-inset ring-[#344158]'
                    : 'text-[#94a3b8] hover:bg-[#151b26] hover:text-[#eef2f7]',
                )}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <Icon
                    className={cn(
                      'h-4 w-4 shrink-0',
                      isActive ? 'text-[#f59e0b]' : 'text-[#64748b]',
                    )}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
              </Link>
            );
          })}

          <div className="pt-4 pb-1 px-3 text-[10px] font-medium uppercase tracking-wider text-[#64748b]">
            Planned Roadmap
          </div>
          {plannedItems.map((item) => {
            const Icon = item.icon;
            return (
              <div
                key={item.label}
                className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-1.5 text-xs text-[#64748b]"
              >
                <span className="flex items-center gap-2.5 truncate">
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                <span className="font-mono-tech text-[10px]">{item.phase}</span>
              </div>
            );
          })}
        </nav>
      </div>

      <div className="border-t border-[#263042] p-4 space-y-3 text-xs">
        {user ? (
          <>
            <div className="space-y-0.5">
              <p className="truncate font-medium text-[#eef2f7]" title={user.email}>
                {user.email}
              </p>
              <p className="font-mono-tech text-[10px] text-[#94a3b8]">
                Role: {activeWorkspace?.role ?? '—'}
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              className="w-full justify-center"
              onClick={() => void handleLogout()}
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign out
            </Button>
          </>
        ) : (
          <div className="flex flex-col gap-2">
            <Link href="/login">
              <Button variant="default" size="sm" className="w-full">
                Sign in
              </Button>
            </Link>
            <Link href="/register">
              <Button variant="secondary" size="sm" className="w-full">
                Create account
              </Button>
            </Link>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#0c0f14] text-[#eef2f7]">
      <aside className="hidden w-64 shrink-0 border-r border-[#263042] bg-[#10141c] lg:block">
        {sidebarContent}
      </aside>

      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/60"
            aria-hidden="true"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-64 max-w-[80vw] border-r border-[#263042] bg-[#10141c]">
            {sidebarContent}
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-4 border-b border-[#263042] bg-[#0c0f14]/90 px-4 backdrop-blur sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <Button
              variant="ghost"
              size="icon"
              className="lg:hidden"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
            >
              <Menu className="h-5 w-5" />
            </Button>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-semibold text-[#eef2f7]">{title}</h1>
              <p className="font-mono-tech hidden text-[11px] text-[#94a3b8] sm:block">
                {activeWorkspace ? activeWorkspace.slug : 'Local Stack'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {statusBadge}
            <a
              href={docsUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[#263042] bg-[#151b26] px-3 text-xs font-medium text-[#cbd5e1] transition-colors hover:border-[#344158] hover:text-[#eef2f7]"
            >
              OpenAPI
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        </header>

        <main
          className={cn('ff-grid-backdrop flex-1 min-w-0', fullBleed ? 'p-0' : 'p-4 sm:p-6 lg:p-8')}
        >
          <div className={cn(fullBleed ? 'h-full w-full' : 'mx-auto max-w-6xl')}>
            {sessionExpired && (
              <div
                role="alert"
                className="mb-4 rounded-lg border border-[#f59e0b]/40 bg-[#f59e0b]/10 px-4 py-3 text-sm text-[#fde68a]"
              >
                Your session expired. Please{' '}
                <Link href="/login" className="font-semibold underline">
                  sign in again
                </Link>{' '}
                to continue.
              </div>
            )}
            {loading ? <div className="text-sm text-[#94a3b8]">Loading session...</div> : children}
          </div>
        </main>
      </div>

      {createOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Create workspace"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
        >
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle>Create Workspace</CardTitle>
              <CardDescription>
                You will be assigned as OWNER of the new tenant workspace.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={(e) => void handleCreateWorkspace(e)} className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="new-workspace-name">Workspace Name</Label>
                  <Input
                    id="new-workspace-name"
                    value={newWsName}
                    onChange={(e) => setNewWsName(e.target.value)}
                    placeholder="e.g. Platform Ops"
                    minLength={2}
                    maxLength={120}
                    required
                    autoFocus
                  />
                </div>
                {newWsError && (
                  <p role="alert" className="text-xs text-[#fda4af]">
                    {newWsError}
                  </p>
                )}
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setCreateOpen(false);
                      setNewWsError(null);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" disabled={creatingWs || newWsName.trim().length < 2}>
                    {creatingWs ? 'Creating...' : 'Create workspace'}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
