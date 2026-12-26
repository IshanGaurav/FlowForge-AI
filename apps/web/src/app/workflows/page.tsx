'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Archive, Copy, ExternalLink, FlaskConical, GitBranch, Plus, Search } from 'lucide-react';
import type {
  WorkflowListStatusFilter,
  WorkflowSummary,
  WorkflowTemplate,
} from '@flowforge/contracts';
import { apiTemplates, apiWorkflows, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

function runStatusVariant(status: string | null | undefined) {
  switch (status) {
    case 'SUCCEEDED':
      return 'teal' as const;
    case 'FAILED':
      return 'rose' as const;
    case 'RUNNING':
    case 'QUEUED':
    case 'CANCEL_REQUESTED':
      return 'amber' as const;
    default:
      return 'neutral' as const;
  }
}

export default function WorkflowsPage() {
  const router = useRouter();
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<WorkflowListStatusFilter>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [creating, setCreating] = useState(false);
  const [templates, setTemplates] = useState<WorkflowTemplate[]>([]);
  const [creatingTemplateId, setCreatingTemplateId] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<WorkflowSummary | null>(null);
  const [archiving, setArchiving] = useState(false);

  const loadWorkflows = useCallback(
    async (appendCursor?: string) => {
      if (!activeWorkspace) {
        setWorkflows([]);
        setLoading(false);
        return;
      }

      if (!appendCursor) {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await apiWorkflows.list(activeWorkspace.id, {
          limit: 20,
          search: search.trim() || undefined,
          status: statusFilter,
          includeArchived: statusFilter === 'archived' || statusFilter === 'all',
          cursor: appendCursor,
        });
        setWorkflows((prev) => (appendCursor ? [...prev, ...res.workflows] : res.workflows));
        setNextCursor(res.pagination.nextCursor);
        setHasMore(res.pagination.hasMore);
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 401) {
          handleSessionExpired();
          return;
        }
        setError(err instanceof ApiClientError ? err.message : 'Failed to load workflows.');
      } finally {
        setLoading(false);
      }
    },
    [activeWorkspace, search, statusFilter, handleSessionExpired],
  );

  useEffect(() => {
    void loadWorkflows();
  }, [loadWorkflows]);

  useEffect(() => {
    if (!activeWorkspace) {
      setTemplates([]);
      return;
    }
    let cancelled = false;
    void apiTemplates
      .list(activeWorkspace.id)
      .then((res) => {
        if (!cancelled) setTemplates(res.templates);
      })
      .catch(() => {
        if (!cancelled) setTemplates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace]);

  const handleCreateFromTemplate = async (tpl: WorkflowTemplate) => {
    if (!activeWorkspace || !csrfToken) return;
    setError(null);
    setCreatingTemplateId(tpl.id);
    try {
      const created = await apiWorkflows.create(
        activeWorkspace.id,
        {
          name: tpl.name,
          description: tpl.description,
          draftDefinition: tpl.definition,
        },
        csrfToken,
      );
      router.push(`/workflows/${created.id}`);
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Failed to create workflow from template.',
      );
    } finally {
      setCreatingTemplateId(null);
    }
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace || !csrfToken) return;
    setError(null);
    setCreating(true);
    try {
      const created = await apiWorkflows.create(
        activeWorkspace.id,
        {
          name: newName.trim(),
          description: newDescription.trim() || null,
        },
        csrfToken,
      );
      setNewName('');
      setNewDescription('');
      router.push(`/workflows/${created.id}`);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to create workflow.');
    } finally {
      setCreating(false);
    }
  };

  const handleDuplicate = async (workflowId: string) => {
    if (!activeWorkspace || !csrfToken) return;
    setError(null);
    try {
      await apiWorkflows.duplicate(activeWorkspace.id, workflowId, csrfToken);
      await loadWorkflows();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to duplicate workflow.');
    }
  };

  const confirmArchive = async () => {
    if (!activeWorkspace || !csrfToken || !archiveTarget) return;
    setArchiving(true);
    setError(null);
    try {
      await apiWorkflows.archive(activeWorkspace.id, archiveTarget.id, csrfToken);
      setArchiveTarget(null);
      await loadWorkflows();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to archive workflow.');
    } finally {
      setArchiving(false);
    }
  };

  if (!user) {
    return (
      <AppShell title="Workflows">
        <Card>
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>Sign in to view and manage workspace workflows.</CardDescription>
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
    <AppShell title="Workflows">
      <div className="space-y-6">
        {can('workflows:write') && (
          <>
            <Card>
              <CardHeader>
                <CardTitle>New Workflow</CardTitle>
                <CardDescription>
                  Create a draft workflow and open it directly in the visual builder.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  onSubmit={(e) => void handleCreate(e)}
                  className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end"
                >
                  <div className="space-y-1.5">
                    <Label htmlFor="wf-name">Name</Label>
                    <Input
                      id="wf-name"
                      required
                      maxLength={120}
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder="e.g. Incident Triage Pipeline"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="wf-desc">Description (optional)</Label>
                    <Input
                      id="wf-desc"
                      maxLength={1000}
                      value={newDescription}
                      onChange={(e) => setNewDescription(e.target.value)}
                      placeholder="Brief workflow purpose"
                    />
                  </div>
                  <Button type="submit" disabled={creating || newName.trim().length === 0}>
                    <Plus className="h-4 w-4" />
                    {creating ? 'Creating...' : 'Create workflow'}
                  </Button>
                </form>
              </CardContent>
            </Card>

            {templates.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle>Create from Template</CardTitle>
                  <CardDescription>
                    Original FlowForge AI starter graphs. Bind compatible fixture or live
                    credentials before publishing and running.
                  </CardDescription>
                </CardHeader>
                <CardContent className="grid gap-3 md:grid-cols-3">
                  {templates.map((tpl) => (
                    <div
                      key={tpl.id}
                      className="flex flex-col justify-between gap-3 rounded-md border border-[#263042] bg-[#121720] p-4"
                    >
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="text-xs font-semibold text-[#eef2f7]">{tpl.name}</p>
                          <Badge variant="amber">
                            <FlaskConical className="mr-1 h-2.5 w-2.5" />
                            Fixture-ready
                          </Badge>
                        </div>
                        <p className="text-[11px] leading-relaxed text-[#94a3b8]">
                          {tpl.description}
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={creatingTemplateId !== null}
                        onClick={() => void handleCreateFromTemplate(tpl)}
                        data-testid={`template-${tpl.id}`}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        {creatingTemplateId === tpl.id ? 'Creating...' : 'Use Template'}
                      </Button>
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}
          </>
        )}

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative w-full sm:max-w-sm">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[#64748b]" />
            <Input
              aria-label="Search workflows"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search workflows by name..."
              className="pl-9"
            />
          </div>
          <div className="flex items-center gap-2">
            <Label htmlFor="wf-status-filter" className="text-xs text-[#94a3b8]">
              Status
            </Label>
            <select
              id="wf-status-filter"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as WorkflowListStatusFilter)}
              className="h-9 rounded-md border border-[#263042] bg-[#0c0f14] px-2.5 text-xs text-[#eef2f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f59e0b]/70"
            >
              <option value="all">All</option>
              <option value="draft">Draft only</option>
              <option value="published">Published</option>
              <option value="archived">Archived</option>
            </select>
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
          <CardHeader>
            <CardTitle>Workspace Workflows ({workflows.length})</CardTitle>
            <CardDescription>
              Draft revisions, immutable published versions, and real execution rollups.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {loading ? (
              <p className="text-sm text-[#94a3b8]">Loading workflows...</p>
            ) : workflows.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                <GitBranch className="h-6 w-6 text-[#475569]" />
                <p className="text-sm text-[#94a3b8]">
                  No workflows match this filter.{' '}
                  {can('workflows:write') ? 'Create a draft above to get started.' : ''}
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {workflows.map((wf) => (
                  <div
                    key={wf.id}
                    className="flex flex-col gap-3 rounded-md border border-[#263042] bg-[#121720] p-4 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/workflows/${wf.id}`}
                          className="truncate text-sm font-semibold text-[#eef2f7] hover:text-[#f59e0b]"
                        >
                          {wf.name}
                        </Link>
                        {wf.archivedAt ? (
                          <Badge variant="rose">Archived</Badge>
                        ) : wf.activeVersionNumber ? (
                          <Badge variant="teal">v{wf.activeVersionNumber} Published</Badge>
                        ) : (
                          <Badge variant="neutral">Draft Only</Badge>
                        )}
                        <span className="font-mono-tech text-[11px] text-[#94a3b8]">
                          rev {wf.draftRevision}
                        </span>
                      </div>
                      {wf.description && (
                        <p className="truncate text-xs text-[#94a3b8]">{wf.description}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-3 pt-0.5 text-[11px] text-[#64748b]">
                        <span className="font-mono-tech">
                          Updated {new Date(wf.updatedAt).toLocaleString()}
                        </span>
                        {typeof wf.runCount === 'number' && wf.runCount > 0 ? (
                          <span className="inline-flex items-center gap-1.5">
                            <span>{wf.runCount} run(s)</span>
                            {wf.latestRunStatus && (
                              <Badge variant={runStatusVariant(wf.latestRunStatus)}>
                                {wf.latestRunStatus}
                              </Badge>
                            )}
                          </span>
                        ) : (
                          <span>No runs yet</span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={`/workflows/${wf.id}`}>
                        <Button variant="secondary" size="sm">
                          <ExternalLink className="h-3.5 w-3.5" />
                          Open Studio
                        </Button>
                      </Link>
                      {can('workflows:write') && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void handleDuplicate(wf.id)}
                        >
                          <Copy className="h-3.5 w-3.5" />
                          Duplicate
                        </Button>
                      )}
                      {can('workflows:archive') && !wf.archivedAt && (
                        <Button variant="outline" size="sm" onClick={() => setArchiveTarget(wf)}>
                          <Archive className="h-3.5 w-3.5" />
                          Archive
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {hasMore && nextCursor && (
              <div className="mt-4 flex justify-center">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void loadWorkflows(nextCursor)}
                >
                  Load more
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {archiveTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Archive workflow confirmation"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle>Archive Workflow?</CardTitle>
              <CardDescription>
                Archiving <strong>{archiveTarget.name}</strong> prevents new edits and executions
                while preserving all published versions and historical execution records.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setArchiveTarget(null)}>
                Cancel
              </Button>
              <Button
                variant="outline"
                className="border-[#f43f5e]/50 text-[#fda4af] hover:bg-[#f43f5e]/15"
                disabled={archiving}
                onClick={() => void confirmArchive()}
              >
                <Archive className="h-3.5 w-3.5" />
                {archiving ? 'Archiving...' : 'Archive Workflow'}
              </Button>
            </CardContent>
          </Card>
        </div>
      )}
    </AppShell>
  );
}
