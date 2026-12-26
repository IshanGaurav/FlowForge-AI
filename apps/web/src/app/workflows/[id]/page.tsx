'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import {
  ArrowLeft,
  CheckCircle2,
  History,
  Play,
  Rocket,
  Save,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import type {
  GraphValidationSummary,
  WorkflowDetail,
  WorkflowVersionSummary,
} from '@flowforge/contracts';
import { apiRuns, apiWorkflows, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export default function WorkflowDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const workflowId = params.id;
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();

  const [workflow, setWorkflow] = useState<WorkflowDetail | null>(null);
  const [versions, setVersions] = useState<WorkflowVersionSummary[]>([]);
  const [selectedVersion, setSelectedVersion] = useState<WorkflowVersionSummary | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [draftJson, setDraftJson] = useState('');
  const [runInputJson, setRunInputJson] = useState('{}');
  const [runIdempotencyKey, setRunIdempotencyKey] = useState('');
  const [validation, setValidation] = useState<GraphValidationSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadWorkflow = useCallback(async () => {
    if (!activeWorkspace || !workflowId) {
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const [wf, verRes] = await Promise.all([
        apiWorkflows.get(activeWorkspace.id, workflowId),
        apiWorkflows.listVersions(activeWorkspace.id, workflowId),
      ]);
      setWorkflow(wf);
      setName(wf.name);
      setDescription(wf.description ?? '');
      setDraftJson(JSON.stringify(wf.draftDefinition, null, 2));
      setVersions(verRes.versions);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load workflow.');
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace, workflowId, handleSessionExpired]);

  useEffect(() => {
    void loadWorkflow();
  }, [loadWorkflow]);

  const parseDraftInput = (): unknown | null => {
    try {
      return JSON.parse(draftJson) as unknown;
    } catch {
      setError('Draft JSON is malformed. Fix syntax errors before saving or validating.');
      return null;
    }
  };

  const handleSave = async () => {
    if (!activeWorkspace || !workflow || !csrfToken) return;
    const parsed = parseDraftInput();
    if (parsed === null) return;

    setBusy('save');
    setError(null);
    setNotice(null);
    try {
      const updated = await apiWorkflows.update(
        activeWorkspace.id,
        workflow.id,
        {
          expectedDraftRevision: workflow.draftRevision,
          name: name.trim(),
          description: description.trim() || null,
          draftDefinition: parsed,
        },
        csrfToken,
      );
      setWorkflow(updated);
      setDraftJson(JSON.stringify(updated.draftDefinition, null, 2));
      setNotice(`Saved draft revision ${updated.draftRevision}.`);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to save draft.');
    } finally {
      setBusy(null);
    }
  };

  const handleValidate = async () => {
    if (!activeWorkspace || !workflow || !csrfToken) return;
    const parsed = parseDraftInput();
    if (parsed === null) return;

    setBusy('validate');
    setError(null);
    setNotice(null);
    try {
      const summary = await apiWorkflows.validate(
        activeWorkspace.id,
        workflow.id,
        csrfToken,
        parsed,
      );
      setValidation(summary);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Validation request failed.');
    } finally {
      setBusy(null);
    }
  };

  const handlePublish = async () => {
    if (!activeWorkspace || !workflow || !csrfToken) return;
    setBusy('publish');
    setError(null);
    setNotice(null);
    try {
      const result = await apiWorkflows.publish(
        activeWorkspace.id,
        workflow.id,
        workflow.draftRevision,
        csrfToken,
      );
      setWorkflow(result.workflow);
      setValidation(result.validation);
      setVersions((prev) => [result.version, ...prev]);
      setNotice(`Published immutable version v${result.version.version}.`);
    } catch (err) {
      if (err instanceof ApiClientError) {
        const detailText =
          err.details.length > 0
            ? ` ${err.details.map((d) => `${d.field ?? 'graph'}: ${d.issue}`).join(' | ')}`
            : '';
        setError(`${err.message}${detailText}`);
      } else {
        setError('Publish failed.');
      }
    } finally {
      setBusy(null);
    }
  };

  const handleRun = async () => {
    if (!activeWorkspace || !workflow || !csrfToken) return;
    let parsedInput: unknown;
    try {
      parsedInput = JSON.parse(runInputJson || '{}') as unknown;
    } catch {
      setError('Run input JSON is malformed. Fix syntax errors before starting execution.');
      return;
    }
    if (parsedInput === null || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) {
      setError('Run input must be a JSON object.');
      return;
    }

    setBusy('run');
    setError(null);
    setNotice(null);
    try {
      const response = await apiRuns.create(
        activeWorkspace.id,
        workflow.id,
        { input: parsedInput as Record<string, unknown> },
        csrfToken,
        runIdempotencyKey || undefined,
      );
      router.push(`/executions/${response.run.id}`);
    } catch (err) {
      if (err instanceof ApiClientError) {
        const detailText =
          err.details.length > 0
            ? ` ${err.details.map((d) => `${d.field ?? 'run'}: ${d.issue}`).join(' | ')}`
            : '';
        setError(`${err.message}${detailText}`);
      } else {
        setError('Failed to start workflow run.');
      }
    } finally {
      setBusy(null);
    }
  };

  if (!user) {
    return (
      <AppShell title="Workflow Editor">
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

  return (
    <AppShell title={workflow ? `Workflow · ${workflow.name}` : 'Workflow Detail'}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link href="/workflows">
            <Button variant="ghost" size="sm">
              <ArrowLeft className="h-4 w-4" />
              Back to Workflows
            </Button>
          </Link>
          {workflow && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="neutral">Draft rev {workflow.draftRevision}</Badge>
              {workflow.activeVersionNumber && (
                <Badge variant="teal">Active v{workflow.activeVersionNumber}</Badge>
              )}
              {workflow.archivedAt && <Badge variant="rose">Archived</Badge>}
            </div>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-4 py-3 text-sm text-[#fecdd3]"
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="rounded-md border border-[#14b8a6]/40 bg-[#14b8a6]/10 px-4 py-3 text-sm text-[#99f6e4]"
          >
            {notice}
          </div>
        )}

        {loading || !workflow ? (
          <p className="text-sm text-[#94a3b8]">
            {loading ? 'Loading workflow...' : 'Workflow not found.'}
          </p>
        ) : (
          <div className="grid gap-6 xl:grid-cols-[1.5fr_1fr]">
            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle>Draft Configuration Editor</CardTitle>
                    <CardDescription>
                      Exercises the live workflow API, optimistic locking, and Kahn DAG validator.
                      Publish a valid deterministic workflow to run it on the Phase 4 engine.
                    </CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-wf-name">Workflow Name</Label>
                    <Input
                      id="edit-wf-name"
                      value={name}
                      disabled={!can('workflows:write') || workflow.archivedAt !== null}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-wf-desc">Description</Label>
                    <Input
                      id="edit-wf-desc"
                      value={description}
                      disabled={!can('workflows:write') || workflow.archivedAt !== null}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="edit-wf-json">Workflow Definition JSON (schemaVersion: 1)</Label>
                  <textarea
                    id="edit-wf-json"
                    value={draftJson}
                    disabled={!can('workflows:write') || workflow.archivedAt !== null}
                    onChange={(e) => setDraftJson(e.target.value)}
                    rows={16}
                    spellCheck={false}
                    className="font-mono-tech w-full rounded-md border border-[#263042] bg-[#0c0f14] p-3 text-xs leading-relaxed text-[#eef2f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f59e0b]/70 disabled:opacity-60"
                  />
                </div>

                <div className="flex flex-wrap gap-2">
                  {can('workflows:write') && !workflow.archivedAt && (
                    <Button onClick={() => void handleSave()} disabled={busy !== null}>
                      <Save className="h-4 w-4" />
                      {busy === 'save' ? 'Saving...' : 'Save Draft'}
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    onClick={() => void handleValidate()}
                    disabled={busy !== null}
                  >
                    <ShieldAlert className="h-4 w-4" />
                    {busy === 'validate' ? 'Validating...' : 'Validate Draft'}
                  </Button>
                  {can('workflows:publish') && !workflow.archivedAt && (
                    <Button
                      variant="outline"
                      onClick={() => void handlePublish()}
                      disabled={busy !== null}
                    >
                      <Rocket className="h-4 w-4" />
                      {busy === 'publish' ? 'Publishing...' : 'Publish Saved Draft'}
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>

            <div className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle>DAG Validation Feedback</CardTitle>
                  <CardDescription>
                    Kahn O(V+E) cycle detection, port checks, reachability, and node config schemas.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {!validation ? (
                    <p className="text-xs text-[#94a3b8]">
                      Click <strong>Validate Draft</strong> to inspect graph structure and config.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      <div className="flex items-center gap-2">
                        {validation.valid ? (
                          <>
                            <CheckCircle2 className="h-5 w-5 text-[#14b8a6]" />
                            <span className="text-sm font-semibold text-[#5eead4]">
                              Valid Publishable DAG
                            </span>
                          </>
                        ) : (
                          <>
                            <XCircle className="h-5 w-5 text-[#f43f5e]" />
                            <span className="text-sm font-semibold text-[#fda4af]">
                              Validation Failed ({validation.errors.length})
                            </span>
                          </>
                        )}
                      </div>

                      <div className="grid grid-cols-2 gap-2 text-xs">
                        <div className="rounded border border-[#263042] bg-[#121720] px-2.5 py-1.5">
                          Structure: {validation.structureValid ? 'Valid' : 'Invalid'}
                        </div>
                        <div className="rounded border border-[#263042] bg-[#121720] px-2.5 py-1.5">
                          Node Config: {validation.configValid ? 'Valid' : 'Invalid'}
                        </div>
                      </div>

                      <p className="text-[11px] text-[#94a3b8]">
                        Executable in Phase 4:{' '}
                        <strong
                          className={
                            validation.executableInCurrentPhase
                              ? 'text-[#5eead4]'
                              : 'text-[#fbbf24]'
                          }
                        >
                          {validation.executableInCurrentPhase ? 'true' : 'false'}
                        </strong>
                        {validation.unsupportedExecutionNodeTypes.length > 0 && (
                          <span className="block pt-1 text-[#fde68a]">
                            Unsupported node types in current runtime:{' '}
                            {validation.unsupportedExecutionNodeTypes.join(', ')}
                          </span>
                        )}
                      </p>

                      {validation.topologicalOrder.length > 0 && (
                        <p className="font-mono-tech text-[11px] text-[#cbd5e1]">
                          Order: {validation.topologicalOrder.join(' → ')}
                        </p>
                      )}

                      {validation.errors.length > 0 && (
                        <ul className="space-y-1.5 text-xs text-[#fecdd3]">
                          {validation.errors.map((item, idx) => (
                            <li
                              key={`${item.code}-${idx}`}
                              className="rounded border border-[#f43f5e]/30 bg-[#f43f5e]/10 px-2.5 py-1.5"
                            >
                              <span className="font-mono-tech font-semibold">[{item.code}]</span>{' '}
                              {item.message}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <Play className="h-4 w-4 text-[#f59e0b]" />
                    <CardTitle>Run Published Version</CardTitle>
                  </div>
                  <CardDescription>
                    Executes the immutable active published version via PostgreSQL outbox + BullMQ
                    worker. Only deterministic Phase 4 nodes are currently executable.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {!workflow.activeVersionId ? (
                    <p className="text-xs text-[#94a3b8]">
                      Publish a valid draft version first before starting an execution.
                    </p>
                  ) : !can('workflows:execute') ? (
                    <p className="text-xs text-[#94a3b8]">
                      Requires <strong>OWNER</strong> or <strong>EDITOR</strong> role to trigger
                      executions.
                    </p>
                  ) : (
                    <>
                      <div className="space-y-1.5">
                        <Label htmlFor="run-input-json">Execution Input (JSON object)</Label>
                        <textarea
                          id="run-input-json"
                          value={runInputJson}
                          onChange={(e) => setRunInputJson(e.target.value)}
                          rows={4}
                          spellCheck={false}
                          className="font-mono-tech w-full rounded-md border border-[#263042] bg-[#0c0f14] p-2.5 text-xs text-[#eef2f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f59e0b]/70"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="run-idem-key">Idempotency-Key (optional)</Label>
                        <Input
                          id="run-idem-key"
                          value={runIdempotencyKey}
                          onChange={(e) => setRunIdempotencyKey(e.target.value)}
                          placeholder="e.g. manual-test-001"
                          maxLength={128}
                        />
                      </div>
                      <Button
                        onClick={() => void handleRun()}
                        disabled={busy !== null || workflow.archivedAt !== null}
                        className="w-full"
                      >
                        <Play className="h-4 w-4" />
                        {busy === 'run'
                          ? 'Starting Run...'
                          : `Run Active v${workflow.activeVersionNumber}`}
                      </Button>
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <History className="h-4 w-4 text-[#94a3b8]" />
                    <CardTitle>Version History ({versions.length})</CardTitle>
                  </div>
                  <CardDescription>
                    Immutable snapshots with canonical SHA-256 digests.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  {versions.length === 0 ? (
                    <p className="text-xs text-[#94a3b8]">No published versions yet.</p>
                  ) : (
                    versions.map((ver) => (
                      <button
                        key={ver.id}
                        type="button"
                        onClick={() =>
                          setSelectedVersion((prev) => (prev?.id === ver.id ? null : ver))
                        }
                        className="w-full rounded-md border border-[#263042] bg-[#121720] p-3 text-left transition-colors hover:border-[#344158] cursor-pointer"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-[#eef2f7]">
                            Version v{ver.version}
                          </span>
                          <span className="font-mono-tech text-[10px] text-[#94a3b8]">
                            {new Date(ver.publishedAt).toLocaleString()}
                          </span>
                        </div>
                        <p className="font-mono-tech mt-1 truncate text-[10px] text-[#64748b]">
                          sha256: {ver.digest}
                        </p>
                      </button>
                    ))
                  )}

                  {selectedVersion && (
                    <pre className="font-mono-tech mt-3 max-h-60 overflow-auto rounded-md border border-[#263042] bg-[#0c0f14] p-3 text-[11px] text-[#cbd5e1]">
                      {JSON.stringify(selectedVersion.definition, null, 2)}
                    </pre>
                  )}
                </CardContent>
              </Card>
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
