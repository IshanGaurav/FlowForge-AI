'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Cpu, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  AI_PROVIDER_NAMES,
  MCP_TOOL_NAMES,
  type AiProviderName,
  type AiProvidersStatusResponse,
  type McpToolName,
  type WorkspaceAiPolicyDto,
  type WorkspaceAiUsageSummary,
} from '@flowforge/contracts';
import { apiAi, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

function statusBadgeVariant(status: string): 'teal' | 'amber' | 'rose' | 'neutral' {
  if (status === 'ready') return 'teal';
  if (status === 'mock_ready') return 'amber';
  if (status === 'missing_credential') return 'rose';
  return 'neutral';
}

function UsageBar({
  label,
  used,
  max,
  unit,
}: {
  label: string;
  used: number;
  max: number;
  unit: string;
}) {
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-[#cbd5e1]">{label}</span>
        <span className="font-mono-tech text-[11px] text-[#eef2f7]">
          {used.toLocaleString()} / {max.toLocaleString()} {unit} ({pct}%)
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-[#1b2230]">
        <div
          className={`h-full transition-all ${pct >= 90 ? 'bg-[#f43f5e]' : pct >= 70 ? 'bg-[#f59e0b]' : 'bg-[#14b8a6]'}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export default function AiUsagePage() {
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();
  const canManage = can('credentials:manage');

  const [policy, setPolicy] = useState<WorkspaceAiPolicyDto | null>(null);
  const [usage, setUsage] = useState<WorkspaceAiUsageSummary | null>(null);
  const [providers, setProviders] = useState<AiProvidersStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Editable form state
  const [enabledProviders, setEnabledProviders] = useState<AiProviderName[]>(['mock']);
  const [allowedTools, setAllowedTools] = useState<McpToolName[]>([...MCP_TOOL_NAMES]);
  const [allowHosted, setAllowHosted] = useState(false);
  const [allowOllama, setAllowOllama] = useState(false);
  const [maxReqHour, setMaxReqHour] = useState('60');
  const [maxTokHour, setMaxTokHour] = useState('60000');
  const [maxTokRun, setMaxTokRun] = useState('12000');
  const [maxSteps, setMaxSteps] = useState('6');
  const [maxTools, setMaxTools] = useState('6');

  const loadAll = useCallback(async () => {
    if (!activeWorkspace) return;
    setLoading(true);
    setError(null);
    try {
      const [pol, usg, prov] = await Promise.all([
        apiAi.getPolicy(activeWorkspace.id),
        apiAi.getUsage(activeWorkspace.id),
        apiAi.getProviders(activeWorkspace.id),
      ]);
      setPolicy(pol);
      setUsage(usg);
      setProviders(prov);

      setEnabledProviders(pol.enabledProviders);
      setAllowedTools(pol.allowedMcpTools);
      setAllowHosted(pol.allowHostedProviders);
      setAllowOllama(pol.allowLocalOllama);
      setMaxReqHour(String(pol.maxRequestsPerHour));
      setMaxTokHour(String(pol.maxTokensPerHour));
      setMaxTokRun(String(pol.maxTokensPerRun));
      setMaxSteps(String(pol.maxStepsPerAgent));
      setMaxTools(String(pol.maxToolCallsPerAgent));
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load AI policy & usage.');
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace, handleSessionExpired]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSavePolicy = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace || !csrfToken || !canManage) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await apiAi.updatePolicy(
        activeWorkspace.id,
        {
          enabledProviders: enabledProviders.length > 0 ? enabledProviders : ['mock'],
          allowedMcpTools: allowedTools,
          allowHostedProviders: allowHosted,
          allowLocalOllama: allowOllama,
          maxRequestsPerHour: Number(maxReqHour),
          maxTokensPerHour: Number(maxTokHour),
          maxTokensPerRun: Number(maxTokRun),
          maxStepsPerAgent: Number(maxSteps),
          maxToolCallsPerAgent: Number(maxTools),
        },
        csrfToken,
      );
      setNotice('Workspace AI policy saved.');
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to save AI policy.');
    } finally {
      setSaving(false);
    }
  };

  if (!user) {
    return (
      <AppShell title="AI & Quotas">
        <Card>
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>
              Sign in to view AI providers, quotas, and workspace policies.
            </CardDescription>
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
    <AppShell title="AI Policy, Providers & Quotas">
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#263042] bg-[#121720] p-4 text-xs text-[#cbd5e1]">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#14b8a6]" />
            <p>
              <strong>Zero-cost default policy:</strong> Hosted LLM providers (Gemini/Groq) and
              local Ollama remain disabled unless explicitly opted in. Phase 7 agents only have
              read-only MCP access (<code>LIVE_WRITE_APPROVAL_REQUIRED</code>).
            </p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-4 py-3 text-xs text-[#fecdd3]"
          >
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-md border border-[#14b8a6]/40 bg-[#14b8a6]/10 px-4 py-3 text-xs text-[#99f6e4]">
            {notice}
          </div>
        )}

        {/* Hourly Usage Meters */}
        {usage && (
          <Card>
            <CardHeader>
              <CardTitle>Hourly Quota Consumption (Real PostgreSQL Reservations)</CardTitle>
              <CardDescription>
                Window: {new Date(usage.windowStart).toLocaleTimeString()} –{' '}
                {new Date(usage.windowEnd).toLocaleTimeString()}
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4 md:grid-cols-2">
              <UsageBar
                label="Workspace Requests"
                used={usage.workspace.usedRequests}
                max={usage.workspace.maxRequests}
                unit="req"
              />
              <UsageBar
                label="Workspace Tokens"
                used={usage.workspace.usedTokens}
                max={usage.workspace.maxTokens}
                unit="tok"
              />
              <UsageBar
                label="Global App Requests"
                used={usage.global.usedRequests}
                max={usage.global.maxRequests}
                unit="req"
              />
              <UsageBar
                label="Global App Tokens"
                used={usage.global.usedTokens}
                max={usage.global.maxTokens}
                unit="tok"
              />
            </CardContent>
          </Card>
        )}

        {/* Provider Status Matrix */}
        {providers && (
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-[#f59e0b]" />
                <CardTitle>Provider Availability & Zero-Cost Policy</CardTitle>
              </div>
              <CardDescription>
                MCP server (<code>flowforge-ops</code>):{' '}
                {providers.mcpServerEnabled ? 'enabled' : 'disabled'} · Read-only tools:{' '}
                {providers.availableMcpTools.join(', ')}
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3 md:grid-cols-2">
              {providers.providers.map((p) => (
                <div
                  key={p.provider}
                  className="space-y-1.5 rounded-md border border-[#263042] bg-[#121720] p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[#eef2f7]">{p.displayName}</span>
                    <Badge variant={statusBadgeVariant(p.effectiveStatus)}>
                      {p.effectiveStatus}
                    </Badge>
                  </div>
                  <p className="font-mono-tech text-[10px] text-[#94a3b8]">
                    models: {p.models.join(', ')}
                  </p>
                  <p className="text-[11px] text-[#cbd5e1]">{p.zeroCostNote}</p>
                  <p className="text-[10px] text-[#94a3b8]">{p.privacyNote}</p>
                </div>
              ))}
            </CardContent>
          </Card>
        )}

        {/* Workspace AI Policy Editor (OWNER only) */}
        {policy && (
          <Card>
            <CardHeader>
              <CardTitle>Workspace AI Policy & Budgets</CardTitle>
              <CardDescription>
                {canManage
                  ? 'Changes apply atomically to all future agent executions in this workspace.'
                  : `Read-only view. Your role (${activeWorkspace?.role ?? '—'}) cannot modify AI policy.`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={(e) => void handleSavePolicy(e)} className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>Enabled Providers</Label>
                    <div className="space-y-1.5 rounded-md border border-[#263042] bg-[#0c0f14] p-3 text-xs">
                      {AI_PROVIDER_NAMES.map((prov) => (
                        <label key={prov} className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            disabled={!canManage}
                            checked={enabledProviders.includes(prov)}
                            onChange={() =>
                              setEnabledProviders((prev) =>
                                prev.includes(prov)
                                  ? prev.filter((p) => p !== prov)
                                  : [...prev, prov],
                              )
                            }
                            className="accent-[#f59e0b]"
                          />
                          <span className="font-mono-tech">{prov}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label>Allowed Read-Only MCP Tools</Label>
                    <div className="space-y-1.5 rounded-md border border-[#263042] bg-[#0c0f14] p-3 text-xs">
                      {MCP_TOOL_NAMES.map((tool) => (
                        <label key={tool} className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            disabled={!canManage}
                            checked={allowedTools.includes(tool)}
                            onChange={() =>
                              setAllowedTools((prev) =>
                                prev.includes(tool)
                                  ? prev.filter((t) => t !== tool)
                                  : [...prev, tool],
                              )
                            }
                            className="accent-[#f59e0b]"
                          />
                          <span className="font-mono-tech">{tool}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap gap-6 text-xs">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!canManage}
                      checked={allowHosted}
                      onChange={(e) => setAllowHosted(e.target.checked)}
                      className="accent-[#f59e0b]"
                    />
                    <span>Opt in to hosted free-tier providers (Gemini/Groq)</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!canManage}
                      checked={allowOllama}
                      onChange={(e) => setAllowOllama(e.target.checked)}
                      className="accent-[#f59e0b]"
                    />
                    <span>Opt in to local loopback Ollama</span>
                  </label>
                </div>

                <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
                  <div className="space-y-1">
                    <Label htmlFor="pol-req-hr">Req / Hour</Label>
                    <Input
                      id="pol-req-hr"
                      disabled={!canManage}
                      type="number"
                      min={1}
                      max={5000}
                      value={maxReqHour}
                      onChange={(e) => setMaxReqHour(e.target.value)}
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pol-tok-hr">Tokens / Hour</Label>
                    <Input
                      id="pol-tok-hr"
                      disabled={!canManage}
                      type="number"
                      min={500}
                      max={2000000}
                      value={maxTokHour}
                      onChange={(e) => setMaxTokHour(e.target.value)}
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pol-tok-run">Tokens / Run</Label>
                    <Input
                      id="pol-tok-run"
                      disabled={!canManage}
                      type="number"
                      min={200}
                      max={200000}
                      value={maxTokRun}
                      onChange={(e) => setMaxTokRun(e.target.value)}
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pol-steps">Max Steps (1-10)</Label>
                    <Input
                      id="pol-steps"
                      disabled={!canManage}
                      type="number"
                      min={1}
                      max={10}
                      value={maxSteps}
                      onChange={(e) => setMaxSteps(e.target.value)}
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pol-tools">Max Tool Calls</Label>
                    <Input
                      id="pol-tools"
                      disabled={!canManage}
                      type="number"
                      min={0}
                      max={10}
                      value={maxTools}
                      onChange={(e) => setMaxTools(e.target.value)}
                      className="h-8 text-xs font-mono-tech"
                    />
                  </div>
                </div>

                {canManage && (
                  <Button type="submit" disabled={saving}>
                    {saving ? 'Saving...' : 'Save AI Policy'}
                  </Button>
                )}
              </form>
            </CardContent>
          </Card>
        )}

        {/* Recent Usage Reservations */}
        {usage && (
          <Card>
            <CardHeader>
              <CardTitle>Recent Quota Reservations ({usage.recentReservations.length})</CardTitle>
              <CardDescription>
                Authoritative PostgreSQL ledger. Ambiguous failures remain conservatively retained
                as <code>SETTLED_UNKNOWN</code>.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {usage.recentReservations.length === 0 ? (
                <p className="text-xs text-[#94a3b8]">No AI quota reservations recorded yet.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#263042] text-[10px] uppercase text-[#94a3b8]">
                        <th className="py-2 pr-3">Provider / Model</th>
                        <th className="py-2 pr-3">Status</th>
                        <th className="py-2 pr-3">Reserved</th>
                        <th className="py-2 pr-3">Actual</th>
                        <th className="py-2 pr-3">Call Key</th>
                        <th className="py-2">Created</th>
                      </tr>
                    </thead>
                    <tbody>
                      {usage.recentReservations.map((r) => (
                        <tr
                          key={r.id}
                          className="border-b border-[#1b2230] font-mono-tech text-[11px]"
                        >
                          <td className="py-2 pr-3 text-[#eef2f7]">
                            {r.provider}/{r.model}{' '}
                            {r.isMock && <span className="text-[#f59e0b]">(MOCK)</span>}
                          </td>
                          <td className="py-2 pr-3">
                            <Badge
                              variant={
                                r.status === 'SETTLED'
                                  ? 'teal'
                                  : r.status === 'SETTLED_UNKNOWN'
                                    ? 'rose'
                                    : r.status === 'RELEASED'
                                      ? 'neutral'
                                      : 'amber'
                              }
                            >
                              {r.status}
                            </Badge>
                          </td>
                          <td className="py-2 pr-3 text-[#cbd5e1]">{r.reservedTokens} tok</td>
                          <td className="py-2 pr-3 text-[#cbd5e1]">
                            {r.actualTotalTokens !== null ? `${r.actualTotalTokens} tok` : '—'}
                          </td>
                          <td className="py-2 pr-3 text-[#64748b] max-w-[200px] truncate">
                            {r.logicalCallKey}
                          </td>
                          <td className="py-2 text-[#64748b]">
                            {new Date(r.createdAt).toLocaleTimeString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </AppShell>
  );
}
