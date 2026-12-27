'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import {
  CheckCircle2,
  FlaskConical,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { CredentialSummary, CredentialTestResult, CredentialType } from '@flowforge/contracts';
import { apiCredentials, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const CREDENTIAL_TYPE_LABELS: Readonly<Record<CredentialType, string>> = {
  GITHUB_APP_INSTALLATION: 'GitHub App Installation',
  GITHUB_TOKEN: 'GitHub Scoped Token',
  GITHUB_WEBHOOK_SECRET: 'GitHub Webhook Secret',
  SLACK_BOT_TOKEN: 'Slack Bot Token',
  SLACK_WEBHOOK: 'Slack Incoming Webhook',
  HTTP_BEARER: 'HTTP Bearer Token',
  HTTP_API_KEY: 'HTTP API Key Header',
  GEMINI_API_KEY: 'Google Gemini API Key (Optional)',
  GROQ_API_KEY: 'Groq API Key (Optional)',
};

const ALL_CREDENTIAL_TYPES = Object.keys(CREDENTIAL_TYPE_LABELS) as CredentialType[];

function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildSecretPayload(
  type: CredentialType,
  fields: Record<string, string>,
): Record<string, unknown> {
  switch (type) {
    case 'GITHUB_APP_INSTALLATION':
      return {
        appId: fields.appId?.trim() ?? '',
        installationId: fields.installationId?.trim() ?? '',
        privateKeyPem: fields.privateKeyPem ?? '',
      };
    case 'GITHUB_TOKEN':
      return { token: fields.token ?? '' };
    case 'GITHUB_WEBHOOK_SECRET':
      return { secret: fields.secret ?? '' };
    case 'SLACK_BOT_TOKEN':
      return { botToken: fields.botToken ?? '' };
    case 'SLACK_WEBHOOK':
      return { webhookUrl: fields.webhookUrl?.trim() ?? '' };
    case 'HTTP_BEARER':
      return { token: fields.token ?? '' };
    case 'HTTP_API_KEY':
      return {
        headerName: fields.headerName?.trim() || 'X-API-Key',
        headerValue: fields.headerValue ?? '',
      };
    case 'GEMINI_API_KEY':
    case 'GROQ_API_KEY':
      return {
        apiKey: fields.apiKey?.trim() ?? '',
      };
  }
}

export default function CredentialsPage() {
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();
  const canManage = can('credentials:manage');

  const [credentials, setCredentials] = useState<CredentialSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [type, setType] = useState<CredentialType>('GITHUB_TOKEN');
  const [label, setLabel] = useState('');
  const [isFixture, setIsFixture] = useState(true);
  const [allowedRepos, setAllowedRepos] = useState('');
  const [allowedChannels, setAllowedChannels] = useState('');
  const [allowedHosts, setAllowedHosts] = useState('');
  const [secretFields, setSecretFields] = useState<Record<string, string>>({});
  const [creating, setCreating] = useState(false);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, CredentialTestResult>>({});
  const [rotateTarget, setRotateTarget] = useState<CredentialSummary | null>(null);
  const [rotateFields, setRotateFields] = useState<Record<string, string>>({});
  const [reEncryptOnly, setReEncryptOnly] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<CredentialSummary | null>(null);
  const [revoking, setRevoking] = useState(false);

  const loadCredentials = useCallback(async () => {
    if (!activeWorkspace || !canManage) {
      setCredentials([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiCredentials.list(activeWorkspace.id);
      setCredentials(res.credentials);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load credentials.');
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace, canManage, handleSessionExpired]);

  useEffect(() => {
    void loadCredentials();
  }, [loadCredentials]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace || !csrfToken) return;
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const metadata: Record<string, unknown> = {};
      if (allowedRepos.trim()) metadata.allowedRepos = splitCsv(allowedRepos);
      if (allowedChannels.trim()) metadata.allowedChannels = splitCsv(allowedChannels);
      if (allowedHosts.trim()) metadata.allowedHosts = splitCsv(allowedHosts);
      if (type === 'GITHUB_APP_INSTALLATION') {
        if (secretFields.appId?.trim()) metadata.appId = secretFields.appId.trim();
        if (secretFields.installationId?.trim())
          metadata.installationId = secretFields.installationId.trim();
      }
      if (type === 'HTTP_API_KEY' && secretFields.headerName?.trim()) {
        metadata.headerName = secretFields.headerName.trim();
      }

      const created = await apiCredentials.create(
        activeWorkspace.id,
        {
          type,
          label: label.trim(),
          isFixture,
          metadata,
          secret: buildSecretPayload(type, secretFields),
        },
        csrfToken,
      );
      setLabel('');
      setAllowedRepos('');
      setAllowedChannels('');
      setAllowedHosts('');
      setSecretFields({});
      setNotice(`Encrypted and saved credential "${created.label}" (${created.keyVersion}).`);
      await loadCredentials();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to save credential.');
    } finally {
      setCreating(false);
    }
  };

  const handleTest = async (cred: CredentialSummary) => {
    if (!activeWorkspace || !csrfToken) return;
    setTestingId(cred.id);
    setError(null);
    try {
      const res = await apiCredentials.test(activeWorkspace.id, cred.id, csrfToken);
      setTestResults((prev) => ({ ...prev, [cred.id]: res }));
      await loadCredentials();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Connection test failed.');
    } finally {
      setTestingId(null);
    }
  };

  const handleRotate = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace || !csrfToken || !rotateTarget) return;
    setRotating(true);
    setError(null);
    setNotice(null);
    try {
      const payload = reEncryptOnly
        ? { reEncryptWithActiveKey: true }
        : { secret: buildSecretPayload(rotateTarget.type, rotateFields) };
      const updated = await apiCredentials.update(
        activeWorkspace.id,
        rotateTarget.id,
        payload,
        csrfToken,
      );
      setNotice(
        `Rotated credential "${updated.label}" to key version ${updated.keyVersion}. Secret values remain write-only.`,
      );
      setRotateTarget(null);
      setRotateFields({});
      setReEncryptOnly(false);
      await loadCredentials();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to rotate credential.');
    } finally {
      setRotating(false);
    }
  };

  const handleRevoke = async () => {
    if (!activeWorkspace || !csrfToken || !revokeTarget) return;
    setRevoking(true);
    setError(null);
    setNotice(null);
    try {
      await apiCredentials.revoke(activeWorkspace.id, revokeTarget.id, csrfToken);
      setNotice(`Revoked credential "${revokeTarget.label}".`);
      setRevokeTarget(null);
      await loadCredentials();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to revoke credential.');
    } finally {
      setRevoking(false);
    }
  };

  const renderSecretInputs = (
    credType: CredentialType,
    values: Record<string, string>,
    onChange: (key: string, val: string) => void,
    prefix: string,
  ) => {
    switch (credType) {
      case 'GITHUB_APP_INSTALLATION':
        return (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${prefix}-app-id`}>App ID</Label>
              <Input
                id={`${prefix}-app-id`}
                required
                autoComplete="off"
                value={values.appId ?? ''}
                onChange={(e) => onChange('appId', e.target.value)}
                placeholder="123456"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${prefix}-inst-id`}>Installation ID</Label>
              <Input
                id={`${prefix}-inst-id`}
                required
                autoComplete="off"
                value={values.installationId ?? ''}
                onChange={(e) => onChange('installationId', e.target.value)}
                placeholder="789012"
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={`${prefix}-pem`}>Private Key (PEM, write-only)</Label>
              <textarea
                id={`${prefix}-pem`}
                required
                rows={3}
                autoComplete="off"
                value={values.privateKeyPem ?? ''}
                onChange={(e) => onChange('privateKeyPem', e.target.value)}
                placeholder="-----BEGIN PRIVATE KEY-----"
                className="font-mono-tech w-full rounded-md border border-[#263042] bg-[#0c0f14] p-2 text-xs text-[#eef2f7]"
              />
            </div>
          </div>
        );
      case 'GITHUB_TOKEN':
        return (
          <div className="space-y-1">
            <Label htmlFor={`${prefix}-gh-token`}>GitHub Token (write-only)</Label>
            <Input
              id={`${prefix}-gh-token`}
              type="password"
              required
              autoComplete="new-password"
              value={values.token ?? ''}
              onChange={(e) => onChange('token', e.target.value)}
              placeholder="ghp_... or fixture token"
            />
          </div>
        );
      case 'GITHUB_WEBHOOK_SECRET':
        return (
          <div className="space-y-1">
            <Label htmlFor={`${prefix}-wh-secret`}>
              Webhook Signing Secret (min 16 chars, write-only)
            </Label>
            <Input
              id={`${prefix}-wh-secret`}
              type="password"
              required
              minLength={16}
              autoComplete="new-password"
              value={values.secret ?? ''}
              onChange={(e) => onChange('secret', e.target.value)}
              placeholder="HMAC-SHA256 shared secret"
            />
          </div>
        );
      case 'SLACK_BOT_TOKEN':
        return (
          <div className="space-y-1">
            <Label htmlFor={`${prefix}-slack-token`}>Slack Bot Token (write-only)</Label>
            <Input
              id={`${prefix}-slack-token`}
              type="password"
              required
              autoComplete="new-password"
              value={values.botToken ?? ''}
              onChange={(e) => onChange('botToken', e.target.value)}
              placeholder="xoxb-... or fixture token"
            />
          </div>
        );
      case 'SLACK_WEBHOOK':
        return (
          <div className="space-y-1">
            <Label htmlFor={`${prefix}-slack-url`}>Slack Webhook URL (write-only)</Label>
            <Input
              id={`${prefix}-slack-url`}
              type="password"
              required
              autoComplete="new-password"
              value={values.webhookUrl ?? ''}
              onChange={(e) => onChange('webhookUrl', e.target.value)}
              placeholder="https://hooks.slack.com/services/..."
            />
          </div>
        );
      case 'HTTP_BEARER':
        return (
          <div className="space-y-1">
            <Label htmlFor={`${prefix}-http-bearer`}>Bearer Token (write-only)</Label>
            <Input
              id={`${prefix}-http-bearer`}
              type="password"
              required
              autoComplete="new-password"
              value={values.token ?? ''}
              onChange={(e) => onChange('token', e.target.value)}
              placeholder="Bearer token value"
            />
          </div>
        );
      case 'HTTP_API_KEY':
        return (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${prefix}-http-hdr`}>Header Name</Label>
              <Input
                id={`${prefix}-http-hdr`}
                autoComplete="off"
                value={values.headerName ?? 'X-API-Key'}
                onChange={(e) => onChange('headerName', e.target.value)}
                placeholder="X-API-Key"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${prefix}-http-val`}>Header Value (write-only)</Label>
              <Input
                id={`${prefix}-http-val`}
                type="password"
                required
                autoComplete="new-password"
                value={values.headerValue ?? ''}
                onChange={(e) => onChange('headerValue', e.target.value)}
                placeholder="API key value"
              />
            </div>
          </div>
        );
      case 'GEMINI_API_KEY':
      case 'GROQ_API_KEY':
        return (
          <div className="space-y-1.5">
            <Label htmlFor={`${type}-key`}>
              {type === 'GEMINI_API_KEY'
                ? 'Gemini API Key (Write-Only)'
                : 'Groq API Key (Write-Only)'}
            </Label>
            <Input
              id={`${type}-key`}
              type="password"
              autoComplete="off"
              required
              value={values.apiKey ?? ''}
              onChange={(e) => onChange('apiKey', e.target.value)}
              placeholder={type === 'GEMINI_API_KEY' ? 'AIza...' : 'gsk_...'}
            />
            <p className="text-[11px] text-[#94a3b8]">
              {type === 'GEMINI_API_KEY'
                ? 'Optional free-tier key. Consumer Gemini subscriptions do not grant API credits; free-tier inputs may be reviewed outside EEA/UK/CH.'
                : 'Optional free-tier key. Hosted providers remain disabled until opted in by both server and workspace AI policy.'}
            </p>
          </div>
        );
    }
  };

  if (!user) {
    return (
      <AppShell title="Credentials">
        <Card>
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>Sign in to manage workspace integration credentials.</CardDescription>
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
    <AppShell title="Credentials & Integrations">
      <div className="space-y-6">
        <div className="flex items-start gap-3 rounded-lg border border-[#263042] bg-[#121720] p-4 text-xs text-[#cbd5e1]">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#14b8a6]" />
          <p>
            Secrets are encrypted server-side with <strong>AES-256-GCM</strong> bound via AAD to
            your workspace, credential ID, type, and key version. Plaintext values are strictly
            write-only and are never returned to browsers, workflow definitions, queue payloads, or
            logs.
          </p>
        </div>

        {!canManage ? (
          <Card>
            <CardHeader>
              <CardTitle>Owner Access Required</CardTitle>
              <CardDescription>
                Your role ({activeWorkspace?.role ?? '—'}) can select compatible active credential
                references inside the workflow studio, but only workspace <strong>OWNER</strong>{' '}
                members can create, test, rotate, or revoke credentials.
              </CardDescription>
            </CardHeader>
          </Card>
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle>Add Credential</CardTitle>
                <CardDescription>
                  Create a fixture credential for zero-cost local/CI verification or a live provider
                  credential (live external writes remain gated until Phase 8 approval workflows).
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={(e) => void handleCreate(e)} className="space-y-4">
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="cred-label">Label</Label>
                      <Input
                        id="cred-label"
                        required
                        minLength={2}
                        maxLength={120}
                        value={label}
                        onChange={(e) => setLabel(e.target.value)}
                        placeholder="e.g. GitHub Fixture Token"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="cred-type">Credential Type</Label>
                      <select
                        id="cred-type"
                        value={type}
                        onChange={(e) => {
                          setType(e.target.value as CredentialType);
                          setSecretFields({});
                        }}
                        className="flex h-9 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2.5 text-xs text-[#eef2f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f59e0b]/70"
                      >
                        {ALL_CREDENTIAL_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {CREDENTIAL_TYPE_LABELS[t]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <label className="flex items-center gap-2 rounded-md border border-[#263042] bg-[#0c0f14] px-3 py-2 text-xs text-[#cbd5e1] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isFixture}
                      onChange={(e) => setIsFixture(e.target.checked)}
                      className="h-4 w-4 accent-[#f59e0b]"
                    />
                    <span>
                      <strong>Fixture mode credential</strong> — routes connector execution to the
                      isolated deterministic fixture transport without contacting external
                      providers.
                    </span>
                  </label>

                  {renderSecretInputs(
                    type,
                    secretFields,
                    (k, v) => setSecretFields((prev) => ({ ...prev, [k]: v })),
                    'create',
                  )}

                  <div className="grid gap-3 md:grid-cols-3">
                    {(type === 'GITHUB_TOKEN' ||
                      type === 'GITHUB_APP_INSTALLATION' ||
                      type === 'GITHUB_WEBHOOK_SECRET') && (
                      <div className="space-y-1">
                        <Label htmlFor="cred-repos">Allowed Repos (comma-separated)</Label>
                        <Input
                          id="cred-repos"
                          value={allowedRepos}
                          onChange={(e) => setAllowedRepos(e.target.value)}
                          placeholder="owner/repo"
                        />
                      </div>
                    )}
                    {(type === 'SLACK_BOT_TOKEN' || type === 'SLACK_WEBHOOK') && (
                      <div className="space-y-1">
                        <Label htmlFor="cred-channels">Allowed Channels (comma-separated)</Label>
                        <Input
                          id="cred-channels"
                          value={allowedChannels}
                          onChange={(e) => setAllowedChannels(e.target.value)}
                          placeholder="#engineering, #alerts"
                        />
                      </div>
                    )}
                    {(type === 'HTTP_BEARER' || type === 'HTTP_API_KEY') && (
                      <div className="space-y-1">
                        <Label htmlFor="cred-hosts">Allowed Hosts (comma-separated)</Label>
                        <Input
                          id="cred-hosts"
                          value={allowedHosts}
                          onChange={(e) => setAllowedHosts(e.target.value)}
                          placeholder="api.example.com"
                        />
                      </div>
                    )}
                  </div>

                  <div className="flex justify-end">
                    <Button type="submit" disabled={creating || label.trim().length < 2}>
                      <Plus className="h-4 w-4" />
                      {creating ? 'Encrypting...' : 'Save Credential'}
                    </Button>
                  </div>
                </form>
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
            {notice && (
              <div
                role="status"
                className="rounded-md border border-[#14b8a6]/40 bg-[#14b8a6]/10 px-4 py-3 text-sm text-[#99f6e4]"
              >
                {notice}
              </div>
            )}

            <Card>
              <CardHeader>
                <CardTitle>Stored Credentials ({credentials.length})</CardTitle>
                <CardDescription>
                  Metadata only — ciphertext, nonces, auth tags, and plaintext secrets are never
                  exposed.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {loading ? (
                  <p className="text-sm text-[#94a3b8]">Loading credentials...</p>
                ) : credentials.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 py-8 text-center">
                    <KeyRound className="h-6 w-6 text-[#475569]" />
                    <p className="text-sm text-[#94a3b8]">
                      No credentials stored in this workspace yet.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {credentials.map((cred) => {
                      const latestTest = testResults[cred.id];
                      return (
                        <div
                          key={cred.id}
                          className="flex flex-col gap-3 rounded-md border border-[#263042] bg-[#121720] p-4"
                        >
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="truncate text-sm font-semibold text-[#eef2f7]">
                                  {cred.label}
                                </span>
                                <Badge variant="neutral">{CREDENTIAL_TYPE_LABELS[cred.type]}</Badge>
                                {cred.isFixture ? (
                                  <Badge variant="amber">
                                    <FlaskConical className="mr-1 h-3 w-3" />
                                    Fixture
                                  </Badge>
                                ) : (
                                  <Badge variant="teal">Live</Badge>
                                )}
                                <Badge variant="neutral">{cred.keyVersion}</Badge>
                                {cred.revokedAt && <Badge variant="rose">Revoked</Badge>}
                                {!cred.revokedAt && cred.lastTestStatus === 'connected' && (
                                  <Badge variant="teal">
                                    <CheckCircle2 className="mr-1 h-3 w-3" />
                                    Connected
                                  </Badge>
                                )}
                                {!cred.revokedAt && cred.lastTestStatus === 'failed' && (
                                  <Badge variant="rose">Test Failed</Badge>
                                )}
                              </div>
                              <p className="font-mono-tech text-[10px] text-[#64748b] break-all">
                                ID: {cred.id}
                                {cred.lastTestedAt
                                  ? ` · Tested ${new Date(cred.lastTestedAt).toLocaleString()}`
                                  : ''}
                              </p>
                            </div>

                            {!cred.revokedAt && (
                              <div className="flex flex-wrap items-center gap-2">
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={testingId === cred.id}
                                  onClick={() => void handleTest(cred)}
                                >
                                  <RefreshCw className="h-3.5 w-3.5" />
                                  {testingId === cred.id ? 'Testing...' : 'Test'}
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    setRotateTarget(cred);
                                    setRotateFields({});
                                    setReEncryptOnly(false);
                                  }}
                                >
                                  Rotate
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="text-[#fda4af] hover:bg-[#f43f5e]/15"
                                  onClick={() => setRevokeTarget(cred)}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  Revoke
                                </Button>
                              </div>
                            )}
                          </div>

                          {latestTest && (
                            <div
                              role="status"
                              className={`rounded border px-3 py-2 text-xs ${
                                latestTest.ok
                                  ? 'border-[#14b8a6]/30 bg-[#14b8a6]/10 text-[#99f6e4]'
                                  : 'border-[#f43f5e]/30 bg-[#f43f5e]/10 text-[#fecdd3]'
                              }`}
                            >
                              [{latestTest.mode} · {latestTest.status}] {latestTest.message}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>

      {/* Rotate Modal */}
      {rotateTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Rotate credential"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <Card className="w-full max-w-lg">
            <CardHeader className="flex flex-row items-start justify-between">
              <div>
                <CardTitle>Rotate {rotateTarget.label}</CardTitle>
                <CardDescription>
                  Replace the write-only secret or re-encrypt under the active server keyring
                  version.
                </CardDescription>
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close rotate dialog"
                onClick={() => setRotateTarget(null)}
              >
                <X className="h-4 w-4" />
              </Button>
            </CardHeader>
            <CardContent>
              <form onSubmit={(e) => void handleRotate(e)} className="space-y-4">
                <label className="flex items-center gap-2 text-xs text-[#cbd5e1] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={reEncryptOnly}
                    onChange={(e) => setReEncryptOnly(e.target.checked)}
                    className="h-4 w-4 accent-[#f59e0b]"
                  />
                  Re-encrypt existing secret under the active server key version only
                </label>

                {!reEncryptOnly &&
                  renderSecretInputs(
                    rotateTarget.type,
                    rotateFields,
                    (k, v) => setRotateFields((prev) => ({ ...prev, [k]: v })),
                    'rotate',
                  )}

                <div className="flex justify-end gap-2">
                  <Button type="button" variant="secondary" onClick={() => setRotateTarget(null)}>
                    Cancel
                  </Button>
                  <Button type="submit" disabled={rotating}>
                    {rotating ? 'Rotating...' : 'Apply Rotation'}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Revoke Confirm Modal */}
      {revokeTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Revoke credential"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <ShieldAlert className="h-5 w-5 text-[#f43f5e]" />
                Revoke Credential?
              </CardTitle>
              <CardDescription>
                Revoking <strong>{revokeTarget.label}</strong> permanently prevents future runs and
                webhooks from decrypting or using it. Existing audit history is retained.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setRevokeTarget(null)}>
                Cancel
              </Button>
              <Button
                variant="outline"
                className="border-[#f43f5e]/50 text-[#fda4af] hover:bg-[#f43f5e]/15"
                disabled={revoking}
                onClick={() => void handleRevoke()}
              >
                {revoking ? 'Revoking...' : 'Confirm Revoke'}
              </Button>
            </CardContent>
          </Card>
        </div>
      )}
    </AppShell>
  );
}
