'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Clock, Pause, Play, Plus, Trash2, Webhook, X } from 'lucide-react';
import type {
  CredentialReference,
  TriggerSummary,
  WebhookDeliverySummary,
  WorkflowVersionSummary,
} from '@flowforge/contracts';
import { apiCredentials, apiTriggers, ApiClientError } from '@/lib/api-client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface TriggersModalProps {
  workspaceId: string;
  workflowId: string;
  activeVersionId: string | null;
  versions: readonly WorkflowVersionSummary[];
  csrfToken: string | null;
  canWrite: boolean;
  onClose: () => void;
}

export function TriggersModal({
  workspaceId,
  workflowId,
  activeVersionId,
  versions,
  csrfToken,
  canWrite,
  onClose,
}: TriggersModalProps) {
  const [triggers, setTriggers] = useState<TriggerSummary[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDeliverySummary[]>([]);
  const [credRefs, setCredRefs] = useState<CredentialReference[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [type, setType] = useState<'WEBHOOK' | 'SCHEDULE'>('SCHEDULE');
  const [name, setName] = useState('');
  const [versionId, setVersionId] = useState(activeVersionId ?? versions[0]?.id ?? '');
  const [credentialId, setCredentialId] = useState('');
  const [cron, setCron] = useState('0 9 * * *');
  const [maxCatchUp, setMaxCatchUp] = useState(1);
  const [ghEvents, setGhEvents] = useState('issues');
  const [ghRepo, setGhRepo] = useState('');
  const [saving, setSaving] = useState(false);

  const webhookCreds = credRefs.filter((c) => c.type === 'GITHUB_WEBHOOK_SECRET');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [trigRes, credRes] = await Promise.all([
        apiTriggers.list(workspaceId, workflowId),
        apiCredentials.listReferences(workspaceId),
      ]);
      setTriggers(trigRes.triggers);
      setCredRefs(credRes.references);

      const webhookTriggers = trigRes.triggers.filter((t) => t.type === 'WEBHOOK');
      if (webhookTriggers.length > 0) {
        const deliveryPages = await Promise.all(
          webhookTriggers.map((t) =>
            apiTriggers.listDeliveries(workspaceId, t.id).catch(() => ({ deliveries: [] })),
          ),
        );
        const merged = deliveryPages
          .flatMap((p) => p.deliveries)
          .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        const seen = new Set<string>();
        const deduped = merged.filter((d) => {
          if (seen.has(d.id)) return false;
          seen.add(d.id);
          return true;
        });
        setDeliveries(deduped.slice(0, 10));
      } else {
        setDeliveries([]);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load triggers.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, workflowId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!csrfToken || !versionId) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const config =
        type === 'SCHEDULE'
          ? {
              cron: cron.trim(),
              timeZone: 'UTC',
              maxCatchUp,
              defaultInput: {},
            }
          : {
              source: 'github',
              events: ghEvents
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
              ...(ghRepo.trim() ? { repository: ghRepo.trim() } : {}),
            };

      const created = await apiTriggers.create(
        workspaceId,
        workflowId,
        {
          type,
          name: name.trim(),
          workflowVersionId: versionId,
          enabled: true,
          credentialId: type === 'WEBHOOK' ? credentialId || null : null,
          config,
        },
        csrfToken,
      );
      setName('');
      setNotice(`Created ${created.type} trigger "${created.name}".`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to create trigger.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (trigger: TriggerSummary) => {
    if (!csrfToken) return;
    setError(null);
    try {
      await apiTriggers.update(
        workspaceId,
        workflowId,
        trigger.id,
        { enabled: !trigger.enabled },
        csrfToken,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to update trigger.');
    }
  };

  const handleRebind = async (trigger: TriggerSummary, newVersionId: string) => {
    if (!csrfToken || !newVersionId || newVersionId === trigger.workflowVersionId) return;
    setError(null);
    try {
      await apiTriggers.update(
        workspaceId,
        workflowId,
        trigger.id,
        { workflowVersionId: newVersionId },
        csrfToken,
      );
      setNotice(`Rebound trigger "${trigger.name}" to the selected published version.`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to rebind version.');
    }
  };

  const handleDelete = async (trigger: TriggerSummary) => {
    if (!csrfToken) return;
    setError(null);
    try {
      await apiTriggers.remove(workspaceId, workflowId, trigger.id, csrfToken);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to delete trigger.');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Workflow Triggers"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <Card className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden">
        <CardHeader className="flex flex-row items-start justify-between border-b border-[#263042]">
          <div>
            <CardTitle>Triggers &amp; Webhook Deliveries</CardTitle>
            <CardDescription>
              Bind durable UTC cron schedules or signed GitHub webhooks to an immutable published
              workflow version.
            </CardDescription>
          </div>
          <Button variant="ghost" size="icon" aria-label="Close triggers" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </CardHeader>

        <CardContent className="flex-1 space-y-5 overflow-y-auto p-5">
          {error && (
            <div
              role="alert"
              className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3 py-2 text-xs text-[#fecdd3]"
            >
              {error}
            </div>
          )}
          {notice && (
            <div
              role="status"
              className="rounded-md border border-[#14b8a6]/40 bg-[#14b8a6]/10 px-3 py-2 text-xs text-[#99f6e4]"
            >
              {notice}
            </div>
          )}

          {canWrite && versions.length > 0 && (
            <form
              onSubmit={(e) => void handleCreate(e)}
              className="space-y-3 rounded-md border border-[#263042] bg-[#0c0f14] p-4"
            >
              <p className="text-xs font-semibold text-[#eef2f7]">Create Trigger</p>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="trig-type">Type</Label>
                  <select
                    id="trig-type"
                    value={type}
                    onChange={(e) => setType(e.target.value as 'WEBHOOK' | 'SCHEDULE')}
                    className="h-8 w-full rounded border border-[#263042] bg-[#151b26] px-2 text-xs text-[#eef2f7]"
                  >
                    <option value="SCHEDULE">Schedule (UTC Cron)</option>
                    <option value="WEBHOOK">GitHub Webhook</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="trig-name">Name</Label>
                  <Input
                    id="trig-name"
                    required
                    minLength={2}
                    maxLength={120}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Daily 09:00 UTC"
                    className="h-8 text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="trig-ver">Pinned Version</Label>
                  <select
                    id="trig-ver"
                    value={versionId}
                    onChange={(e) => setVersionId(e.target.value)}
                    className="h-8 w-full rounded border border-[#263042] bg-[#151b26] px-2 text-xs text-[#eef2f7]"
                  >
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        v{v.version}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {type === 'SCHEDULE' ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="trig-cron">Cron Expression (5-field UTC)</Label>
                    <Input
                      id="trig-cron"
                      required
                      value={cron}
                      onChange={(e) => setCron(e.target.value)}
                      placeholder="0 9 * * *"
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="trig-catchup">Max Catch-up Occurrences (0–5)</Label>
                    <Input
                      id="trig-catchup"
                      type="number"
                      min={0}
                      max={5}
                      value={maxCatchUp}
                      onChange={(e) => setMaxCatchUp(Number(e.target.value) || 0)}
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor="trig-cred">Webhook Secret Credential</Label>
                    <select
                      id="trig-cred"
                      required
                      value={credentialId}
                      onChange={(e) => setCredentialId(e.target.value)}
                      className="h-8 w-full rounded border border-[#263042] bg-[#151b26] px-2 text-xs text-[#eef2f7]"
                    >
                      <option value="">Select secret...</option>
                      {webhookCreds.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                          {c.isFixture ? ' (fixture)' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="trig-events">Events (comma-separated)</Label>
                    <Input
                      id="trig-events"
                      value={ghEvents}
                      onChange={(e) => setGhEvents(e.target.value)}
                      placeholder="issues, pull_request"
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="trig-repo">Repo filter (optional)</Label>
                    <Input
                      id="trig-repo"
                      value={ghRepo}
                      onChange={(e) => setGhRepo(e.target.value)}
                      placeholder="owner/repo"
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={saving || name.trim().length < 2}>
                  <Plus className="h-3.5 w-3.5" />
                  {saving ? 'Saving...' : 'Add Trigger'}
                </Button>
              </div>
            </form>
          )}

          {versions.length === 0 && (
            <p className="rounded border border-[#f59e0b]/30 bg-[#f59e0b]/10 p-3 text-xs text-[#fde68a]">
              Publish a workflow version before creating webhook or schedule triggers.
            </p>
          )}

          <div className="space-y-2">
            <p className="text-xs font-semibold text-[#eef2f7]">
              Configured Triggers ({triggers.length})
            </p>
            {loading ? (
              <p className="text-xs text-[#94a3b8]">Loading triggers...</p>
            ) : triggers.length === 0 ? (
              <p className="text-xs text-[#64748b]">No triggers configured for this workflow.</p>
            ) : (
              triggers.map((trig) => (
                <div
                  key={trig.id}
                  className="space-y-2 rounded-md border border-[#263042] bg-[#121720] p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {trig.type === 'SCHEDULE' ? (
                        <Clock className="h-3.5 w-3.5 text-[#f59e0b]" />
                      ) : (
                        <Webhook className="h-3.5 w-3.5 text-[#14b8a6]" />
                      )}
                      <span className="font-semibold text-[#eef2f7]">{trig.name}</span>
                      <Badge variant={trig.enabled ? 'teal' : 'neutral'}>
                        {trig.enabled ? 'Enabled' : 'Disabled'}
                      </Badge>
                      <Badge variant="neutral">v{trig.workflowVersionNumber}</Badge>
                      {trig.skippedCount > 0 && (
                        <Badge variant="amber">skipped={trig.skippedCount}</Badge>
                      )}
                    </div>
                    {canWrite && (
                      <div className="flex items-center gap-1.5">
                        <select
                          aria-label={`Pinned version for ${trig.name}`}
                          value={trig.workflowVersionId}
                          onChange={(e) => void handleRebind(trig, e.target.value)}
                          className="h-7 rounded border border-[#263042] bg-[#0c0f14] px-1.5 text-[11px] text-[#cbd5e1]"
                        >
                          {versions.map((v) => (
                            <option key={v.id} value={v.id}>
                              Bind v{v.version}
                            </option>
                          ))}
                        </select>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleToggle(trig)}
                        >
                          {trig.enabled ? (
                            <>
                              <Pause className="h-3 w-3" /> Disable
                            </>
                          ) : (
                            <>
                              <Play className="h-3 w-3" /> Enable
                            </>
                          )}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Delete trigger ${trig.name}`}
                          className="text-[#fda4af] hover:bg-[#f43f5e]/15"
                          onClick={() => void handleDelete(trig)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    )}
                  </div>
                  <div className="font-mono-tech space-y-0.5 text-[10px] text-[#94a3b8]">
                    {trig.nextDueAt && (
                      <p>Next due (UTC): {new Date(trig.nextDueAt).toISOString()}</p>
                    )}
                    {trig.webhookEndpointPath && (
                      <p className="break-all">Webhook path: {trig.webhookEndpointPath}</p>
                    )}
                    {trig.lastTriggeredAt && (
                      <p>Last triggered: {new Date(trig.lastTriggeredAt).toLocaleString()}</p>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="space-y-2 border-t border-[#263042] pt-4">
            <p className="text-xs font-semibold text-[#eef2f7]">
              Recent Webhook Deliveries ({deliveries.length})
            </p>
            {deliveries.length === 0 ? (
              <p className="text-xs text-[#64748b]">No webhook deliveries recorded yet.</p>
            ) : (
              <div className="space-y-1">
                {deliveries.map((d) => (
                  <div
                    key={d.id}
                    className="font-mono-tech flex flex-wrap items-center justify-between gap-2 rounded border border-[#263042] bg-[#0c0f14] px-2.5 py-1.5 text-[10px] text-[#cbd5e1]"
                  >
                    <span className="break-all">
                      {d.eventName}
                      {d.eventAction ? `.${d.eventAction}` : ''} · {d.repository ?? '—'} ·{' '}
                      {d.externalDeliveryId}
                    </span>
                    <Badge variant={d.status === 'ACCEPTED' ? 'teal' : 'neutral'}>{d.status}</Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
