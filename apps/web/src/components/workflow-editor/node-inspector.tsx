'use client';

import { useEffect, useState } from 'react';
import { Copy, Info, Plus, Trash2 } from 'lucide-react';
import {
  COMPATIBLE_CREDENTIAL_TYPES_BY_NODE,
  DEFAULT_ALLOWED_MODELS,
  MCP_TOOL_NAMES,
  NODE_REGISTRY_SPEC,
  type AiProviderName,
  type CredentialReference,
  type GraphValidationError,
} from '@flowforge/contracts';
import { apiCredentials } from '@/lib/api-client';
import type { FlowCanvasNode } from '@/lib/workflow-canvas-adapter';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface NodeInspectorProps {
  workspaceId?: string | null;
  node: FlowCanvasNode | null;
  allNodes?: readonly FlowCanvasNode[];
  errors: readonly GraphValidationError[];
  readOnly: boolean;
  onUpdateNode: (
    nodeId: string,
    patch: { label?: string; config?: Record<string, unknown> },
  ) => void;
  onDuplicateNode: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
}

type PrimitiveKind = 'string' | 'number' | 'boolean' | 'null';

function detectKind(value: unknown): PrimitiveKind {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (value === null) return 'null';
  return 'string';
}

function coercePrimitive(kind: PrimitiveKind, raw: string): string | number | boolean | null {
  if (kind === 'null') return null;
  if (kind === 'boolean') return raw === 'true';
  if (kind === 'number') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  return raw;
}

export function NodeInspector({
  workspaceId,
  node,
  allNodes = [],
  errors,
  readOnly,
  onUpdateNode,
  onDuplicateNode,
  onDeleteNode,
}: NodeInspectorProps) {
  const [newTransformKey, setNewTransformKey] = useState('');
  const [credRefs, setCredRefs] = useState<CredentialReference[]>([]);

  useEffect(() => {
    if (!workspaceId) {
      setCredRefs([]);
      return;
    }
    let cancelled = false;
    void apiCredentials
      .listReferences(workspaceId)
      .then((res) => {
        if (!cancelled) setCredRefs(res.references);
      })
      .catch(() => {
        if (!cancelled) setCredRefs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  if (!node) {
    return (
      <div className="flex h-full flex-col justify-center bg-[#10141c] p-5 text-center">
        <p className="text-xs font-medium text-[#cbd5e1]">No node selected</p>
        <p className="mt-1 text-[11px] text-[#64748b]">
          Select a node on the canvas to configure its label, parameters, and retry settings.
        </p>
      </div>
    );
  }

  const spec = NODE_REGISTRY_SPEC[node.data.nodeType];
  const cfg = node.data.config ?? {};
  const nodeErrors = errors.filter((e) => e.nodeId === node.id);

  const setConfigField = (key: string, value: unknown) => {
    const next = { ...cfg };
    if (value === undefined || value === '') {
      delete next[key];
    } else {
      next[key] = value;
    }
    onUpdateNode(node.id, { config: next });
  };

  const renderCredentialSelect = (nodeType: string, labelText = 'Credential Reference') => {
    const allowedTypes = COMPATIBLE_CREDENTIAL_TYPES_BY_NODE[nodeType] ?? [];
    const compatible = credRefs.filter(
      (c) => c.revokedAt === null && allowedTypes.includes(c.type),
    );
    const currentVal = typeof cfg.credentialRef === 'string' ? cfg.credentialRef : '';
    return (
      <div className="space-y-1">
        <Label htmlFor={`cred-ref-${node.id}`}>{labelText}</Label>
        <select
          id={`cred-ref-${node.id}`}
          disabled={readOnly}
          value={currentVal}
          onChange={(e) => setConfigField('credentialRef', e.target.value)}
          className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
        >
          <option value="">None selected</option>
          {compatible.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label} ({c.type}
              {c.isFixture ? ' · fixture' : ' · live'})
            </option>
          ))}
        </select>
        {compatible.length === 0 && (
          <p className="text-[10px] text-[#64748b]">
            Add a compatible credential on the Credentials page (never paste raw secrets here).
          </p>
        )}
      </div>
    );
  };

  const renderTransformEditor = () => {
    const fields =
      cfg.fields && typeof cfg.fields === 'object' && !Array.isArray(cfg.fields)
        ? (cfg.fields as Record<string, unknown>)
        : {};

    const updateField = (key: string, value: unknown) => {
      setConfigField('fields', { ...fields, [key]: value });
    };

    const removeField = (key: string) => {
      const next = { ...fields };
      delete next[key];
      setConfigField('fields', next);
    };

    const addField = () => {
      const trimmed = newTransformKey.trim();
      if (!trimmed || Object.prototype.hasOwnProperty.call(fields, trimmed)) return;
      updateField(trimmed, '');
      setNewTransformKey('');
    };

    return (
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <Label className="text-[11px]">Output Field Mappings</Label>
          <span className="font-mono-tech text-[10px] text-[#64748b]">
            $input.* · $prev.* · $nodes.*
          </span>
        </div>
        <div className="space-y-2">
          {Object.entries(fields).map(([key, value]) => {
            const kind = detectKind(value);
            return (
              <div
                key={key}
                className="space-y-1.5 rounded-md border border-[#263042] bg-[#0c0f14] p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-tech truncate text-[11px] font-medium text-[#eef2f7]">
                    {key}
                  </span>
                  <div className="flex items-center gap-1">
                    <select
                      aria-label={`Type for mapping ${key}`}
                      disabled={readOnly}
                      value={kind}
                      onChange={(e) =>
                        updateField(
                          key,
                          coercePrimitive(e.target.value as PrimitiveKind, String(value ?? '')),
                        )
                      }
                      className="h-6 rounded border border-[#263042] bg-[#151b26] px-1 text-[10px] text-[#cbd5e1]"
                    >
                      <option value="string">string</option>
                      <option value="number">number</option>
                      <option value="boolean">boolean</option>
                      <option value="null">null</option>
                    </select>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => removeField(key)}
                        aria-label={`Remove mapping ${key}`}
                        className="rounded p-1 text-[#64748b] hover:text-[#fda4af] cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
                {kind === 'boolean' ? (
                  <select
                    aria-label={`Value for mapping ${key}`}
                    disabled={readOnly}
                    value={String(Boolean(value))}
                    onChange={(e) => updateField(key, e.target.value === 'true')}
                    className="h-8 w-full rounded border border-[#263042] bg-[#151b26] px-2 text-xs text-[#eef2f7]"
                  >
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : kind === 'null' ? (
                  <p className="font-mono-tech text-[10px] text-[#64748b]">null</p>
                ) : (
                  <Input
                    aria-label={`Value for mapping ${key}`}
                    disabled={readOnly}
                    type={kind === 'number' ? 'number' : 'text'}
                    value={value === undefined ? '' : String(value)}
                    onChange={(e) => updateField(key, coercePrimitive(kind, e.target.value))}
                    placeholder={kind === 'string' ? '$input.field or literal' : '0'}
                    className="h-8 text-xs font-mono-tech"
                  />
                )}
              </div>
            );
          })}
        </div>
        {!readOnly && (
          <div className="flex gap-1.5">
            <Input
              aria-label="New transform field key"
              value={newTransformKey}
              onChange={(e) => setNewTransformKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addField();
                }
              }}
              placeholder="New field key..."
              className="h-8 text-xs font-mono-tech"
            />
            <Button type="button" size="sm" variant="secondary" onClick={addField}>
              <Plus className="h-3.5 w-3.5" />
              Add
            </Button>
          </div>
        )}
      </div>
    );
  };

  const renderConditionEditor = () => {
    const valKind = detectKind(cfg.value);
    const operator = String(cfg.operator ?? 'equals');
    return (
      <div className="space-y-3">
        <div className="space-y-1">
          <Label htmlFor="cond-field">Field Path</Label>
          <Input
            id="cond-field"
            disabled={readOnly}
            value={String(cfg.field ?? '')}
            onChange={(e) => setConfigField('field', e.target.value)}
            placeholder="input.severity"
            className="h-8 text-xs font-mono-tech"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="cond-op">Operator</Label>
          <select
            id="cond-op"
            disabled={readOnly}
            value={operator}
            onChange={(e) => setConfigField('operator', e.target.value)}
            className="flex h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
          >
            <option value="equals">equals</option>
            <option value="notEquals">notEquals</option>
            <option value="contains">contains</option>
            <option value="exists">exists</option>
            <option value="gt">gt</option>
            <option value="gte">gte</option>
            <option value="lt">lt</option>
            <option value="lte">lte</option>
          </select>
        </div>
        {operator !== 'exists' && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="cond-value">Comparison Value</Label>
              <select
                aria-label="Condition value type"
                disabled={readOnly}
                value={valKind}
                onChange={(e) =>
                  setConfigField(
                    'value',
                    coercePrimitive(e.target.value as PrimitiveKind, String(cfg.value ?? '')),
                  )
                }
                className="h-6 rounded border border-[#263042] bg-[#151b26] px-1 text-[10px] text-[#cbd5e1]"
              >
                <option value="string">string</option>
                <option value="number">number</option>
                <option value="boolean">boolean</option>
                <option value="null">null</option>
              </select>
            </div>
            {valKind === 'boolean' ? (
              <select
                id="cond-value"
                disabled={readOnly}
                value={String(Boolean(cfg.value))}
                onChange={(e) => setConfigField('value', e.target.value === 'true')}
                className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
              >
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : valKind === 'null' ? (
              <p className="font-mono-tech rounded border border-[#263042] bg-[#0c0f14] px-2 py-1.5 text-xs text-[#64748b]">
                null
              </p>
            ) : (
              <Input
                id="cond-value"
                disabled={readOnly}
                type={valKind === 'number' ? 'number' : 'text'}
                value={cfg.value === undefined ? '' : String(cfg.value)}
                onChange={(e) => setConfigField('value', coercePrimitive(valKind, e.target.value))}
                className="h-8 text-xs font-mono-tech"
              />
            )}
          </div>
        )}
      </div>
    );
  };

  const renderSchemaFields = () => {
    switch (node.data.nodeType) {
      case 'manualTrigger':
        return (
          <div className="space-y-1">
            <Label htmlFor="manual-desc">Description</Label>
            <Input
              id="manual-desc"
              disabled={readOnly}
              value={String(cfg.description ?? '')}
              onChange={(e) => setConfigField('description', e.target.value)}
              maxLength={240}
              placeholder="Manual trigger description"
              className="h-8 text-xs"
            />
          </div>
        );
      case 'transform':
        return renderTransformEditor();
      case 'condition':
        return renderConditionEditor();
      case 'join':
        return (
          <div className="space-y-1">
            <Label htmlFor="join-strategy">Join Strategy</Label>
            <select
              id="join-strategy"
              disabled={readOnly}
              value={String(cfg.strategy ?? 'waitForAllActive')}
              onChange={(e) => setConfigField('strategy', e.target.value)}
              className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
            >
              <option value="waitForAllActive">waitForAllActive</option>
            </select>
          </div>
        );
      case 'output':
        return (
          <div className="space-y-1">
            <Label htmlFor="output-label">Output Label</Label>
            <Input
              id="output-label"
              disabled={readOnly}
              value={String(cfg.label ?? '')}
              onChange={(e) => setConfigField('label', e.target.value)}
              maxLength={120}
              placeholder="e.g. final-report"
              className="h-8 text-xs"
            />
          </div>
        );
      case 'webhookTrigger':
        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="wh-source">Source</Label>
              <select
                id="wh-source"
                disabled={readOnly}
                value={String(cfg.source ?? 'github')}
                onChange={(e) => setConfigField('source', e.target.value)}
                className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
              >
                <option value="github">github</option>
              </select>
            </div>
            {renderCredentialSelect('webhookTrigger', 'Webhook Signing Credential')}
          </div>
        );
      case 'scheduleTrigger':
        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="sched-cron">Cron Expression (5-field UTC)</Label>
              <Input
                id="sched-cron"
                disabled={readOnly}
                value={String(cfg.cron ?? '')}
                onChange={(e) => setConfigField('cron', e.target.value)}
                placeholder="0 9 * * *"
                className="h-8 text-xs font-mono-tech"
              />
            </div>
            <p className="text-[10px] text-[#64748b]">Time zone: UTC (fixed).</p>
          </div>
        );
      case 'githubRead':
      case 'githubAction':
        return (
          <div className="space-y-2.5">
            <div className="space-y-1">
              <Label htmlFor="gh-op">Operation</Label>
              <select
                id="gh-op"
                disabled={readOnly}
                value={String(
                  cfg.operation ??
                    (node.data.nodeType === 'githubRead' ? 'listIssues' : 'addComment'),
                )}
                onChange={(e) => setConfigField('operation', e.target.value)}
                className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
              >
                {node.data.nodeType === 'githubRead' ? (
                  <>
                    <option value="getIssue">getIssue</option>
                    <option value="listIssues">listIssues</option>
                    <option value="listPullRequests">listPullRequests</option>
                    <option value="getChecks">getChecks</option>
                  </>
                ) : (
                  <>
                    <option value="addComment">addComment</option>
                    <option value="addLabels">addLabels</option>
                  </>
                )}
              </select>
            </div>
            <Input
              aria-label="Repository owner"
              disabled={readOnly}
              value={String(cfg.owner ?? '')}
              onChange={(e) => setConfigField('owner', e.target.value)}
              placeholder="owner"
              className="h-8 text-xs font-mono-tech"
            />
            <Input
              aria-label="Repository name"
              disabled={readOnly}
              value={String(cfg.repo ?? '')}
              onChange={(e) => setConfigField('repo', e.target.value)}
              placeholder="repo"
              className="h-8 text-xs font-mono-tech"
            />
            <Input
              aria-label="Issue number"
              disabled={readOnly}
              type="number"
              min={1}
              value={cfg.issueNumber !== undefined ? String(cfg.issueNumber) : ''}
              onChange={(e) =>
                setConfigField(
                  'issueNumber',
                  e.target.value === '' ? undefined : Number(e.target.value),
                )
              }
              placeholder="Issue # (if required)"
              className="h-8 text-xs font-mono-tech"
            />
            {node.data.nodeType === 'githubAction' &&
              (cfg.operation ?? 'addComment') === 'addComment' && (
                <textarea
                  aria-label="Comment body template"
                  disabled={readOnly}
                  rows={3}
                  value={String(cfg.commentBody ?? '')}
                  onChange={(e) => setConfigField('commentBody', e.target.value)}
                  placeholder="Comment body template (supports {{$input.*}})"
                  className="w-full rounded-md border border-[#263042] bg-[#0c0f14] p-2 text-xs text-[#eef2f7]"
                />
              )}
            {node.data.nodeType === 'githubAction' && cfg.operation === 'addLabels' && (
              <Input
                aria-label="Labels (comma-separated)"
                disabled={readOnly}
                value={Array.isArray(cfg.labels) ? cfg.labels.join(', ') : ''}
                onChange={(e) =>
                  setConfigField(
                    'labels',
                    e.target.value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  )
                }
                placeholder="triage, needs-review"
                className="h-8 text-xs font-mono-tech"
              />
            )}
            {renderCredentialSelect(node.data.nodeType)}
          </div>
        );
      case 'httpRequest':
        return (
          <div className="space-y-2.5">
            <select
              aria-label="HTTP method"
              disabled={readOnly}
              value={String(cfg.method ?? 'GET')}
              onChange={(e) => setConfigField('method', e.target.value)}
              className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
              <option value="PUT">PUT</option>
              <option value="PATCH">PATCH</option>
              <option value="DELETE">DELETE</option>
            </select>
            <Input
              aria-label="Request URL"
              disabled={readOnly}
              value={String(cfg.url ?? '')}
              onChange={(e) => setConfigField('url', e.target.value)}
              placeholder="https://api.example.com/..."
              className="h-8 text-xs font-mono-tech"
            />
            {renderCredentialSelect('httpRequest')}
          </div>
        );
      case 'slackNotify':
        return (
          <div className="space-y-2.5">
            <Input
              aria-label="Slack channel"
              disabled={readOnly}
              value={String(cfg.channel ?? '')}
              onChange={(e) => setConfigField('channel', e.target.value)}
              placeholder="#engineering"
              className="h-8 text-xs font-mono-tech"
            />
            <textarea
              aria-label="Message template"
              disabled={readOnly}
              value={String(cfg.messageTemplate ?? '')}
              onChange={(e) => setConfigField('messageTemplate', e.target.value)}
              rows={3}
              placeholder="Message template (supports {{$input.*}})"
              className="w-full rounded-md border border-[#263042] bg-[#0c0f14] p-2 text-xs text-[#eef2f7]"
            />
            {renderCredentialSelect('slackNotify')}
          </div>
        );
      case 'aiAgent': {
        const provider = String(cfg.provider ?? 'mock') as AiProviderName;
        const selectedTools = Array.isArray(cfg.allowedTools)
          ? cfg.allowedTools.filter((t): t is string => typeof t === 'string')
          : [];
        const modelSuggestions = DEFAULT_ALLOWED_MODELS[provider] ?? [];
        const toggleTool = (toolName: string) => {
          const next = selectedTools.includes(toolName)
            ? selectedTools.filter((t) => t !== toolName)
            : [...selectedTools, toolName];
          setConfigField('allowedTools', next);
        };
        return (
          <div className="space-y-3">
            {provider === 'mock' ? (
              <div className="rounded-md border border-[#f59e0b]/40 bg-[#f59e0b]/10 p-2 text-[10px] text-[#fde68a]">
                <strong>MOCK PROVIDER:</strong> Deterministic local execution (INR 0). Clearly
                labeled as mock in events, DB history, and UI.
              </div>
            ) : (
              <div className="rounded-md border border-[#344158] bg-[#151b26] p-2 text-[10px] text-[#cbd5e1]">
                Real provider selected (<strong>{provider}</strong>). Must be enabled in both server
                env and workspace <strong>AI &amp; Quotas</strong> policy. Never falls back silently
                to mock.
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="agent-provider">LLM Provider</Label>
              <select
                id="agent-provider"
                aria-label="AI provider"
                disabled={readOnly}
                value={provider}
                onChange={(e) => {
                  const nextProv = e.target.value as AiProviderName;
                  const defaultModel = DEFAULT_ALLOWED_MODELS[nextProv]?.[0] ?? '';
                  onUpdateNode(node.id, {
                    config: {
                      ...cfg,
                      provider: nextProv,
                      ...(defaultModel ? { model: defaultModel } : {}),
                    },
                  });
                }}
                className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
              >
                <option value="mock">mock (Deterministic Local)</option>
                <option value="gemini">gemini (Free Tier Optional)</option>
                <option value="groq">groq (Free Tier Optional)</option>
                <option value="ollama">ollama (Local Loopback)</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-model">Model Identifier</Label>
              <Input
                id="agent-model"
                aria-label="Model name"
                list={`agent-models-${node.id}`}
                disabled={readOnly}
                value={String(cfg.model ?? '')}
                onChange={(e) => setConfigField('model', e.target.value)}
                placeholder={modelSuggestions[0] ?? 'model identifier'}
                className="h-8 text-xs font-mono-tech"
              />
              <datalist id={`agent-models-${node.id}`}>
                {modelSuggestions.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-schema">Structured Output Schema</Label>
              <select
                id="agent-schema"
                aria-label="Output schema"
                disabled={readOnly}
                value={String(cfg.outputSchema ?? 'generic')}
                onChange={(e) => setConfigField('outputSchema', e.target.value)}
                className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
              >
                <option value="issue_triage">issue_triage (Proposal only)</option>
                <option value="engineering_report">engineering_report</option>
                <option value="generic">generic</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-instructions">Workflow Instructions</Label>
              <textarea
                id="agent-instructions"
                aria-label="Agent instructions"
                disabled={readOnly}
                value={String(cfg.instructions ?? '')}
                onChange={(e) => setConfigField('instructions', e.target.value)}
                rows={3}
                placeholder="Instructions..."
                className="w-full rounded-md border border-[#263042] bg-[#0c0f14] p-2 text-xs text-[#eef2f7]"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Allowed Read-Only MCP Tools (flowforge-ops)</Label>
              <div className="space-y-1 rounded-md border border-[#263042] bg-[#0c0f14] p-2">
                {MCP_TOOL_NAMES.map((tool) => (
                  <label
                    key={tool}
                    className="flex items-center gap-2 font-mono-tech text-[11px] text-[#cbd5e1] cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      disabled={readOnly}
                      checked={selectedTools.includes(tool)}
                      onChange={() => toggleTool(tool)}
                      className="rounded border-[#344158] bg-[#151b26] accent-[#f59e0b]"
                    />
                    <span>{tool}</span>
                  </label>
                ))}
              </div>
              <p className="text-[10px] text-[#64748b]">
                External writes are blocked in Phase 7 (LIVE_WRITE_APPROVAL_REQUIRED).
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="agent-max-steps">Max Steps (1-10)</Label>
                <Input
                  id="agent-max-steps"
                  aria-label="Max steps"
                  disabled={readOnly}
                  type="number"
                  min={1}
                  max={10}
                  value={String(cfg.maxSteps ?? 3)}
                  onChange={(e) =>
                    setConfigField(
                      'maxSteps',
                      Math.max(1, Math.min(10, Number(e.target.value) || 1)),
                    )
                  }
                  className="h-8 text-xs font-mono-tech"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="agent-max-tools">Max Tool Calls</Label>
                <Input
                  id="agent-max-tools"
                  aria-label="Max tool calls"
                  disabled={readOnly}
                  type="number"
                  min={0}
                  max={10}
                  value={String(cfg.maxToolCalls ?? 2)}
                  onChange={(e) =>
                    setConfigField(
                      'maxToolCalls',
                      Math.max(0, Math.min(10, Number(e.target.value) || 0)),
                    )
                  }
                  className="h-8 text-xs font-mono-tech"
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-max-tokens">Token Budget</Label>
              <Input
                id="agent-max-tokens"
                aria-label="Max tokens"
                disabled={readOnly}
                type="number"
                min={200}
                max={64000}
                value={cfg.maxTokens !== undefined ? String(cfg.maxTokens) : ''}
                onChange={(e) =>
                  setConfigField(
                    'maxTokens',
                    e.target.value === '' ? undefined : Number(e.target.value),
                  )
                }
                placeholder="8000"
                className="h-8 text-xs font-mono-tech"
              />
            </div>
            {(provider === 'gemini' || provider === 'groq') &&
              renderCredentialSelect('aiAgent', 'Provider API Key Credential')}
          </div>
        );
      }
      case 'humanApproval': {
        const actionCandidates = allNodes.filter((n) => {
          if (n.id === node.id) return false;
          if (n.data.nodeType === 'githubAction' || n.data.nodeType === 'slackNotify') return true;
          if (n.data.nodeType === 'httpRequest') {
            const method = String((n.data.config ?? {}).method ?? 'GET').toUpperCase();
            return method !== 'GET' && method !== 'HEAD';
          }
          return false;
        });
        const sourceCandidates = allNodes.filter((n) => n.id !== node.id);
        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="approval-summary">Approval Summary</Label>
              <textarea
                id="approval-summary"
                aria-label="Approval summary"
                disabled={readOnly}
                value={String(cfg.summary ?? '')}
                onChange={(e) => setConfigField('summary', e.target.value)}
                rows={3}
                placeholder="Describe what the reviewer must inspect before authorizing..."
                className="w-full rounded-md border border-[#263042] bg-[#0c0f14] p-2 text-xs text-[#eef2f7]"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="approval-target">Target Action Node (Required)</Label>
              <select
                id="approval-target"
                aria-label="Target action node"
                disabled={readOnly}
                value={String(cfg.targetActionNodeId ?? '')}
                onChange={(e) => setConfigField('targetActionNodeId', e.target.value)}
                className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
              >
                <option value="">Select mutation node...</option>
                {actionCandidates.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.data.label || n.id} ({n.data.nodeType})
                  </option>
                ))}
              </select>
              {actionCandidates.length === 0 && (
                <p className="text-[10px] text-[#fde68a]">
                  Add a downstream githubAction, slackNotify, or write httpRequest node to bind.
                </p>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="approval-source">Proposal Source Node (Optional)</Label>
              <select
                id="approval-source"
                aria-label="Proposal source node"
                disabled={readOnly}
                value={String(cfg.proposalSourceNodeId ?? '')}
                onChange={(e) => setConfigField('proposalSourceNodeId', e.target.value)}
                className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
              >
                <option value="">Auto-detect upstream AI/node</option>
                {sourceCandidates.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.data.label || n.id} ({n.data.nodeType})
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="approval-expiry">Expiry (min)</Label>
                <Input
                  id="approval-expiry"
                  aria-label="Expiry minutes"
                  disabled={readOnly}
                  type="number"
                  min={5}
                  max={10080}
                  value={String(cfg.expiryMinutes ?? 1440)}
                  onChange={(e) => setConfigField('expiryMinutes', Number(e.target.value) || 1440)}
                  className="h-8 text-xs font-mono-tech"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="approval-reject">On Reject</Label>
                <select
                  id="approval-reject"
                  aria-label="Rejection behavior"
                  disabled={readOnly}
                  value={String(cfg.rejectionBehavior ?? 'fail_run')}
                  onChange={(e) => setConfigField('rejectionBehavior', e.target.value)}
                  className="h-8 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
                >
                  <option value="fail_run">Fail run</option>
                  <option value="skip_target">Skip target branch</option>
                </select>
              </div>
            </div>
          </div>
        );
      }
    }
  };

  return (
    <div className="flex h-full flex-col bg-[#10141c]">
      <div className="flex items-center justify-between border-b border-[#263042] p-3">
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold text-[#eef2f7]">Node Inspector</p>
          <p className="font-mono-tech truncate text-[10px] text-[#64748b]">{node.id}</p>
        </div>
        <Badge variant={spec.executableInCurrentPhase ? 'teal' : 'neutral'}>
          {spec.executableInCurrentPhase ? 'Executable' : 'Pending'}
        </Badge>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-3 text-xs">
        {!spec.executableInCurrentPhase && (
          <div className="flex items-start gap-2 rounded-md border border-[#f59e0b]/30 bg-[#f59e0b]/10 p-2.5 text-[11px] text-[#fde68a]">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <p>
              Configuration schema is supported and saved, but runtime execution for{' '}
              <span className="font-mono-tech">{node.data.nodeType}</span> belongs to a later phase.
              Never enter raw API keys here.
            </p>
          </div>
        )}

        <div className="space-y-1">
          <Label htmlFor="node-label-input">Display Label</Label>
          <Input
            id="node-label-input"
            disabled={readOnly}
            value={node.data.label ?? ''}
            onChange={(e) => onUpdateNode(node.id, { label: e.target.value })}
            placeholder={spec.label}
            maxLength={120}
            className="h-8 text-xs"
          />
        </div>

        <div className="space-y-2 border-t border-[#263042] pt-3">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748b]">
            Configuration ({node.data.nodeType})
          </p>
          {renderSchemaFields()}
        </div>

        <div className="grid grid-cols-2 gap-2 border-t border-[#263042] pt-3">
          <div className="space-y-1">
            <Label htmlFor="node-timeout">Timeout (ms)</Label>
            <Input
              id="node-timeout"
              disabled={readOnly}
              type="number"
              min={100}
              max={300000}
              value={cfg.timeoutMs !== undefined ? String(cfg.timeoutMs) : ''}
              onChange={(e) =>
                setConfigField(
                  'timeoutMs',
                  e.target.value === '' ? undefined : Number(e.target.value),
                )
              }
              placeholder="15000"
              className="h-8 text-xs font-mono-tech"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="node-retries">Max Retries</Label>
            <Input
              id="node-retries"
              disabled={readOnly}
              type="number"
              min={0}
              max={5}
              value={cfg.maxRetries !== undefined ? String(cfg.maxRetries) : ''}
              onChange={(e) =>
                setConfigField(
                  'maxRetries',
                  e.target.value === '' ? undefined : Number(e.target.value),
                )
              }
              placeholder="2"
              className="h-8 text-xs font-mono-tech"
            />
          </div>
        </div>

        {nodeErrors.length > 0 && (
          <div className="space-y-1.5 border-t border-[#263042] pt-3">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-[#fda4af]">
              Validation Issues ({nodeErrors.length})
            </p>
            {nodeErrors.map((err, i) => (
              <div
                key={`${err.code}-${i}`}
                role="alert"
                className="rounded border border-[#f43f5e]/30 bg-[#f43f5e]/10 px-2.5 py-1.5 text-[11px] text-[#fecdd3]"
              >
                <span className="font-mono-tech font-semibold">[{err.code}]</span> {err.message}
              </div>
            ))}
          </div>
        )}
      </div>

      {!readOnly && (
        <div className="flex gap-2 border-t border-[#263042] p-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="flex-1"
            onClick={() => onDuplicateNode(node.id)}
          >
            <Copy className="h-3.5 w-3.5" />
            Duplicate
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-[#fda4af] hover:bg-[#f43f5e]/15"
            onClick={() => onDeleteNode(node.id)}
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete
          </Button>
        </div>
      )}
    </div>
  );
}
