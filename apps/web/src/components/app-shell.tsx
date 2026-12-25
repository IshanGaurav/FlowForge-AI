'use client';

import { useState } from 'react';
import {
  Activity,
  CheckSquare,
  ExternalLink,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  Menu,
  PlayCircle,
  Settings,
  X,
} from 'lucide-react';
import { getApiBaseUrl } from '@/lib/api-client';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { BackendStatusDashboard } from '@/components/backend-status-dashboard';

type NavKey =
  | 'dashboard'
  | 'workflows'
  | 'executions'
  | 'approvals'
  | 'credentials'
  | 'observability'
  | 'settings';

interface NavItem {
  readonly key: NavKey;
  readonly label: string;
  readonly icon: typeof LayoutDashboard;
  readonly phaseLabel?: string;
  readonly description?: string;
}

const NAV_ITEMS: readonly NavItem[] = [
  { key: 'dashboard', label: 'System Dashboard', icon: LayoutDashboard },
  {
    key: 'workflows',
    label: 'Workflows',
    icon: GitBranch,
    phaseLabel: 'Phase 5',
    description:
      'Draft authoring, DAG validation, React Flow canvas, and immutable published versions are scheduled for subsequent phases.',
  },
  {
    key: 'executions',
    label: 'Executions',
    icon: PlayCircle,
    phaseLabel: 'Phase 4',
    description:
      'Durable run timelines, node attempts, SSE live event streaming, cancellation, and safe reruns will appear here once the DAG engine is built.',
  },
  {
    key: 'approvals',
    label: 'Approvals',
    icon: CheckSquare,
    phaseLabel: 'Phase 8',
    description:
      'Atomic human-in-the-loop approval queues bound to exact proposed action hashes are planned after agent and connector foundations.',
  },
  {
    key: 'credentials',
    label: 'Credentials',
    icon: KeyRound,
    phaseLabel: 'Phase 6',
    description:
      'Encrypted AES-256-GCM workspace credential references and least-privilege connector configuration are not yet implemented.',
  },
  {
    key: 'observability',
    label: 'Observability',
    icon: Activity,
    phaseLabel: 'Phase 8',
    description:
      'Redacted execution logs, OpenTelemetry traces, quota tracking, and AI evaluation datasets belong to later phases.',
  },
  {
    key: 'settings',
    label: 'Settings',
    icon: Settings,
    phaseLabel: 'Phase 3',
    description:
      'Workspace membership management, RBAC policies, and quota settings depend on Phase 3 authentication and authorization.',
  },
];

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

export function AppShell() {
  const [activeNav, setActiveNav] = useState<NavKey>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [apiStatus, setApiStatus] = useState<'checking' | 'ready' | 'degraded' | 'offline'>(
    'checking',
  );

  const selectedItem = NAV_ITEMS.find((item) => item.key === activeNav) ?? NAV_ITEMS[0]!;
  const docsUrl = `${getApiBaseUrl()}/api/docs`;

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

  const handleSelectNav = (key: NavKey) => {
    setActiveNav(key);
    setMobileMenuOpen(false);
  };

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between">
      <div>
        <div className="flex h-16 items-center justify-between border-b border-[#263042] px-4">
          <FlowForgeLogo />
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

        <nav aria-label="Primary navigation" className="space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = item.key === activeNav;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => handleSelectNav(item.key)}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors cursor-pointer',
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
                {item.phaseLabel && (
                  <span className="font-mono-tech shrink-0 text-[10px] text-[#64748b]">
                    {item.phaseLabel}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="border-t border-[#263042] p-4 text-xs text-[#94a3b8]">
        <p className="font-medium text-[#cbd5e1]">Development Shell</p>
        <p className="mt-1 leading-relaxed">
          Original modular platform baseline. No simulated workflow data or paid cloud services.
        </p>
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
              <h1 className="truncate text-sm font-semibold text-[#eef2f7]">
                {selectedItem.label}
              </h1>
              <p className="font-mono-tech hidden text-[11px] text-[#94a3b8] sm:block">
                FlowForge AI · Phase 2 · Local Engineering Environment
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
              OpenAPI Docs
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        </header>

        <main className="ff-grid-backdrop flex-1 p-4 sm:p-6 lg:p-8">
          <div className="mx-auto max-w-6xl">
            {activeNav === 'dashboard' ? (
              <BackendStatusDashboard onStatusChange={setApiStatus} />
            ) : (
              <Card className="mx-auto max-w-2xl">
                <CardHeader>
                  <div className="flex items-center justify-between">
                    <CardTitle>{selectedItem.label}</CardTitle>
                    {selectedItem.phaseLabel && (
                      <Badge variant="amber">Planned · {selectedItem.phaseLabel}</Badge>
                    )}
                  </div>
                  <CardDescription>Not implemented in Phase 2</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <p className="text-sm leading-relaxed text-[#cbd5e1]">
                    {selectedItem.description}
                  </p>
                  <Button variant="secondary" onClick={() => setActiveNav('dashboard')}>
                    Return to System Dashboard
                  </Button>
                </CardContent>
              </Card>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
