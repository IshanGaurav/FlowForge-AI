'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Archive, Copy, ExternalLink, Plus, Search } from 'lucide-react';
import type { WorkflowSummary } from '@flowforge/contracts';
import { apiWorkflows, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export default function WorkflowsPage() {
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [search, setSearch] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [creating, setCreating] = useState(false);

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
          includeArchived,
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
    [activeWorkspace, search, includeArchived, handleSessionExpired],
  );

  useEffect(() => {
    void loadWorkflows();
  }, [loadWorkflows]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace || !csrfToken) return;
    setError(null);
    setCreating(true);
    try {
      await apiWorkflows.create(
        activeWorkspace.id,
        {
          name: newName.trim(),
          description: newDescription.trim() || null,
        },
        csrfToken,
      );
      setNewName('');
      setNewDescription('');
      await loadWorkflows();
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

  const handleArchive = async (workflowId: string) => {
    if (!activeWorkspace || !csrfToken) return;
    setError(null);
    try {
      await apiWorkflows.archive(activeWorkspace.id, workflowId, csrfToken);
      await loadWorkflows();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to archive workflow.');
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
          <Card>
            <CardHeader>
              <CardTitle>Create Draft Workflow</CardTitle>
              <CardDescription>
                Provisions a starter draft definition ready for DAG validation, immutable version
                publishing, and Phase 4 deterministic workflow execution.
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
                    placeholder="e.g. GitHub Issue Triage"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wf-desc">Description (optional)</Label>
                  <Input
                    id="wf-desc"
                    maxLength={1000}
                    value={newDescription}
                    onChange={(e) => setNewDescription(e.target.value)}
                    placeholder="Short purpose note"
                  />
                </div>
                <Button type="submit" disabled={creating || newName.trim().length === 0}>
                  <Plus className="h-4 w-4" />
                  {creating ? 'Creating...' : 'Create workflow'}
                </Button>
              </form>
            </CardContent>
          </Card>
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
          <label className="inline-flex items-center gap-2 text-xs text-[#cbd5e1] cursor-pointer">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
              className="rounded border-[#263042] bg-[#0c0f14]"
            />
            Include archived
          </label>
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
              Real database-backed drafts and immutable published version references.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {loading ? (
              <p className="text-sm text-[#94a3b8]">Loading workflows...</p>
            ) : workflows.length === 0 ? (
              <p className="text-sm text-[#94a3b8]">
                No workflows found. {can('workflows:write') ? 'Create your first draft above.' : ''}
              </p>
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
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={`/workflows/${wf.id}`}>
                        <Button variant="secondary" size="sm">
                          <ExternalLink className="h-3.5 w-3.5" />
                          Open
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
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void handleArchive(wf.id)}
                        >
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
    </AppShell>
  );
}
