'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  CheckCircle2,
  Clock,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { ApprovalDetail, ApprovalStatus, ApprovalSummary } from '@flowforge/contracts';
import { apiApprovals, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';

const STATUS_TABS: readonly { label: string; value: ApprovalStatus | 'ALL' }[] = [
  { label: 'Pending', value: 'PENDING' },
  { label: 'Approved', value: 'APPROVED' },
  { label: 'Rejected', value: 'REJECTED' },
  { label: 'Expired', value: 'EXPIRED' },
  { label: 'Invalidated', value: 'INVALIDATED' },
  { label: 'All', value: 'ALL' },
];

function statusVariant(status: ApprovalStatus): 'amber' | 'teal' | 'rose' | 'neutral' {
  if (status === 'PENDING') return 'amber';
  if (status === 'APPROVED') return 'teal';
  if (status === 'CANCELLED') return 'neutral';
  return 'rose';
}

function ApprovalsPageInner() {
  const searchParams = useSearchParams();
  const initialSelected = searchParams.get('selected');
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();

  const [statusFilter, setStatusFilter] = useState<ApprovalStatus | 'ALL'>(
    initialSelected ? 'ALL' : 'PENDING',
  );
  const [approvals, setApprovals] = useState<ApprovalSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialSelected);
  const [detail, setDetail] = useState<ApprovalDetail | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [decisionReason, setDecisionReason] = useState('');
  const [confirmDecision, setConfirmDecision] = useState<'APPROVE' | 'REJECT' | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const canDecide = can('approvals:decide');

  const fetchList = useCallback(
    async (cursor?: string, append = false) => {
      if (!activeWorkspace) return;
      setLoadingList(true);
      setError(null);
      try {
        const res = await apiApprovals.list(activeWorkspace.id, {
          status: statusFilter === 'ALL' ? undefined : statusFilter,
          cursor,
          limit: 20,
        });
        setApprovals((prev) => (append ? [...prev, ...res.approvals] : res.approvals));
        setNextCursor(res.pagination.nextCursor);
        if (!append && !selectedId && res.approvals.length > 0) {
          setSelectedId(res.approvals[0]!.id);
        }
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 401) {
          handleSessionExpired();
          return;
        }
        setError(err instanceof ApiClientError ? err.message : 'Failed to load approvals.');
      } finally {
        setLoadingList(false);
      }
    },
    [activeWorkspace, statusFilter, selectedId, handleSessionExpired],
  );

  const fetchDetail = useCallback(
    async (id: string) => {
      if (!activeWorkspace) return;
      setLoadingDetail(true);
      try {
        const res = await apiApprovals.get(activeWorkspace.id, id);
        setDetail(res);
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 401) {
          handleSessionExpired();
          return;
        }
        setDetail(null);
        setError(err instanceof ApiClientError ? err.message : 'Failed to load approval details.');
      } finally {
        setLoadingDetail(false);
      }
    },
    [activeWorkspace, handleSessionExpired],
  );

  useEffect(() => {
    if (user && activeWorkspace) {
      void fetchList(undefined, false);
    }
  }, [user, activeWorkspace, statusFilter, fetchList]);

  useEffect(() => {
    if (user && activeWorkspace && selectedId) {
      void fetchDetail(selectedId);
    } else {
      setDetail(null);
    }
  }, [user, activeWorkspace, selectedId, fetchDetail]);

  const handleSubmitDecision = async () => {
    if (!activeWorkspace || !detail || !confirmDecision || !csrfToken || submitting) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiApprovals.decide(
        activeWorkspace.id,
        detail.id,
        {
          decision: confirmDecision,
          expectedProposalDigest: detail.proposalDigest,
          reason: decisionReason.trim() || undefined,
        },
        csrfToken,
      );
      setNotice(
        `Decision recorded: ${res.approval.status}. Workflow run status: ${res.runStatus}.`,
      );
      setConfirmDecision(null);
      setDecisionReason('');
      await Promise.all([fetchDetail(detail.id), fetchList(undefined, false)]);
    } catch (err) {
      setConfirmDecision(null);
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Failed to submit approval decision. Please refresh.',
      );
      await fetchDetail(detail.id);
    } finally {
      setSubmitting(false);
    }
  };

  if (!user) {
    return (
      <AppShell title="Approvals Inbox">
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
    <AppShell
      title="Approvals Inbox"
      statusBadge={
        <Badge variant={canDecide ? 'teal' : 'neutral'}>
          {canDecide ? 'Reviewer Access' : 'Read-Only'}
        </Badge>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            className="flex flex-wrap gap-1.5"
            role="tablist"
            aria-label="Approval status filter"
          >
            {STATUS_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={statusFilter === tab.value}
                onClick={() => {
                  setStatusFilter(tab.value);
                  setSelectedId(null);
                }}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                  statusFilter === tab.value
                    ? 'bg-[#f59e0b]/20 text-[#fde68a] ring-1 ring-inset ring-[#f59e0b]/50'
                    : 'bg-[#151b26] text-[#94a3b8] hover:text-[#eef2f7]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={loadingList}
            onClick={() => {
              void fetchList(undefined, false);
              if (selectedId) void fetchDetail(selectedId);
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>

        {!canDecide && (
          <div className="flex items-start gap-2 rounded-md border border-[#344158] bg-[#151b26] px-4 py-2.5 text-xs text-[#cbd5e1]">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#f59e0b]" />
            <p>
              Your role (<strong>{activeWorkspace?.role}</strong>) has read-only access to the
              Approval Inbox. Only <strong>OWNER</strong> and <strong>APPROVER</strong> members can
              approve or reject external actions.
            </p>
          </div>
        )}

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

        <div className="grid gap-4 lg:grid-cols-[360px_1fr]">
          {/* Left: Approval List */}
          <Card className="min-w-0">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">Requests ({approvals.length})</CardTitle>
              <CardDescription className="text-xs">
                Exact-action authorization queue bound to immutable SHA-256 digests.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {loadingList && approvals.length === 0 ? (
                <p className="text-xs text-[#94a3b8]">Loading approval requests...</p>
              ) : approvals.length === 0 ? (
                <p className="rounded-md border border-dashed border-[#263042] p-4 text-center text-xs text-[#64748b]">
                  No approvals match this filter.
                </p>
              ) : (
                approvals.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`approval-item-${item.id}`}
                    onClick={() => {
                      setSelectedId(item.id);
                      setNotice(null);
                      setError(null);
                    }}
                    className={`w-full space-y-1.5 rounded-md border p-3 text-left transition-colors cursor-pointer ${
                      selectedId === item.id
                        ? 'border-[#f59e0b] bg-[#1b2230]'
                        : 'border-[#263042] bg-[#121720] hover:border-[#344158]'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-mono-tech text-[11px] font-semibold text-[#eef2f7]">
                        {item.operation}
                      </span>
                      <Badge variant={statusVariant(item.status)}>{item.status}</Badge>
                    </div>
                    <p className="truncate text-xs text-[#cbd5e1]">{item.summary}</p>
                    <p className="font-mono-tech truncate text-[10px] text-[#94a3b8]">
                      {item.destination}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[10px] text-[#64748b]">
                      <span>{item.workflowName ?? 'Workflow'}</span>
                      <span>·</span>
                      <span>{item.transportMode}</span>
                      {item.sourceIsMock && <span className="text-[#fde68a]">· mock AI</span>}
                    </div>
                  </button>
                ))
              )}
              {nextCursor && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full"
                  disabled={loadingList}
                  onClick={() => void fetchList(nextCursor, true)}
                >
                  Load more
                </Button>
              )}
            </CardContent>
          </Card>

          {/* Right: Exact-Action Review Pane */}
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle className="text-sm">Exact-Action Review</CardTitle>
              <CardDescription className="text-xs">
                Verify the exact destination, operation, and normalized payload before deciding.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {loadingDetail ? (
                <p className="text-xs text-[#94a3b8]">Loading approval details...</p>
              ) : !detail ? (
                <p className="text-xs text-[#64748b]">Select an approval request to inspect it.</p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#263042] pb-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={statusVariant(detail.status)}
                        data-testid="approval-detail-status"
                      >
                        {detail.status}
                      </Badge>
                      <Badge variant="neutral">{detail.transportMode}</Badge>
                      {detail.sourceIsMock && <Badge variant="amber">MOCK AI</Badge>}
                      {detail.sourceProvider && (
                        <Badge variant="neutral">
                          {detail.sourceProvider}
                          {detail.sourceModel ? ` / ${detail.sourceModel}` : ''}
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={`/executions/${detail.runId}`}>
                        <Button variant="outline" size="sm">
                          View Run
                          <ExternalLink className="h-3 w-3" />
                        </Button>
                      </Link>
                      {can('audit:read') && (
                        <Link href={`/audit?runId=${detail.runId}`}>
                          <Button variant="ghost" size="sm">
                            Audit Log
                          </Button>
                        </Link>
                      )}
                    </div>
                  </div>

                  <div className="grid gap-3 text-xs sm:grid-cols-2">
                    <div className="rounded border border-[#263042] bg-[#0c0f14] p-2.5">
                      <p className="text-[10px] uppercase text-[#64748b]">Workflow &amp; Version</p>
                      <p className="mt-0.5 font-medium text-[#eef2f7]">
                        {detail.workflowName ?? detail.workflowId} (v
                        {detail.workflowVersionNumber ?? '?'})
                      </p>
                    </div>
                    <div className="rounded border border-[#263042] bg-[#0c0f14] p-2.5">
                      <p className="text-[10px] uppercase text-[#64748b]">Target Destination</p>
                      <p className="font-mono-tech mt-0.5 text-[#eef2f7] break-all">
                        {detail.destination}
                      </p>
                    </div>
                    <div className="rounded border border-[#263042] bg-[#0c0f14] p-2.5">
                      <p className="text-[10px] uppercase text-[#64748b]">Requested / Expires</p>
                      <p className="mt-0.5 text-[#cbd5e1]">
                        <Clock className="mr-1 inline h-3 w-3" />
                        {new Date(detail.createdAt).toLocaleString()} →{' '}
                        {new Date(detail.expiresAt).toLocaleString()}
                      </p>
                    </div>
                    <div className="rounded border border-[#263042] bg-[#0c0f14] p-2.5">
                      <p className="text-[10px] uppercase text-[#64748b]">
                        Connector / Action Node
                      </p>
                      <p className="font-mono-tech mt-0.5 text-[#cbd5e1]">
                        {detail.operation} → {detail.targetActionNodeId}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748b]">
                      Summary
                    </p>
                    <p className="rounded border border-[#263042] bg-[#121720] p-3 text-xs text-[#eef2f7]">
                      {detail.summary}
                    </p>
                  </div>

                  <div className="space-y-1">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748b]">
                      Exact Normalized Action Payload (Escaped Plaintext)
                    </p>
                    <pre
                      data-testid="approval-normalized-payload"
                      className="font-mono-tech max-h-72 overflow-auto rounded-md border border-[#263042] bg-[#0c0f14] p-3 text-[11px] text-[#cbd5e1] whitespace-pre-wrap break-words"
                    >
                      {JSON.stringify(detail.normalizedProposal, null, 2)}
                    </pre>
                  </div>

                  <div className="space-y-1">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748b]">
                      Canonical SHA-256 Proposal Digest
                    </p>
                    <p
                      data-testid="approval-proposal-digest"
                      className="font-mono-tech rounded border border-[#263042] bg-[#0c0f14] px-3 py-2 text-[11px] text-[#5eead4] break-all"
                    >
                      {detail.proposalDigest}
                    </p>
                  </div>

                  {detail.decidedAt && (
                    <div className="rounded-md border border-[#263042] bg-[#121720] p-3 text-xs space-y-1">
                      <p className="flex items-center gap-1.5 font-medium text-[#eef2f7]">
                        {detail.decision === 'APPROVE' ? (
                          <CheckCircle2 className="h-4 w-4 text-[#14b8a6]" />
                        ) : (
                          <XCircle className="h-4 w-4 text-[#f43f5e]" />
                        )}
                        Decision: {detail.decision}
                      </p>
                      <p className="text-[#94a3b8]">
                        Reviewer: {detail.decidedByEmail ?? detail.decidedByUserId ?? 'unknown'} ·{' '}
                        {new Date(detail.decidedAt).toLocaleString()}
                      </p>
                      {detail.decisionReason && (
                        <p className="text-[#cbd5e1]">Comment: {detail.decisionReason}</p>
                      )}
                      {detail.consumedEffectKey && (
                        <p className="font-mono-tech text-[10px] text-[#5eead4]">
                          Consumed by effect: {detail.consumedEffectKey}
                        </p>
                      )}
                    </div>
                  )}

                  {detail.invalidationReason && (
                    <div className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 p-3 text-xs text-[#fecdd3]">
                      <strong>Invalidated:</strong> {detail.invalidationReason}
                    </div>
                  )}

                  {detail.linkedEffects && detail.linkedEffects.length > 0 && (
                    <div className="space-y-2 border-t border-[#263042] pt-3">
                      <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748b]">
                        Linked External Effects ({detail.linkedEffects.length})
                      </p>
                      {detail.linkedEffects.map((eff) => (
                        <div
                          key={eff.id}
                          className="font-mono-tech rounded border border-[#263042] bg-[#0c0f14] p-2.5 text-[11px] text-[#cbd5e1]"
                        >
                          {eff.connectorKind}.{eff.action} · <strong>{eff.status}</strong> ·{' '}
                          {eff.transportMode}
                          {eff.externalRef ? ` · ref=${eff.externalRef}` : ''}
                        </div>
                      ))}
                    </div>
                  )}

                  {detail.status === 'PENDING' && canDecide && (
                    <div className="space-y-3 border-t border-[#263042] pt-4">
                      <div className="space-y-1">
                        <Label htmlFor="decision-reason">Decision Comment (Optional)</Label>
                        <textarea
                          id="decision-reason"
                          value={decisionReason}
                          onChange={(e) => setDecisionReason(e.target.value)}
                          maxLength={500}
                          rows={2}
                          placeholder="Record rationale for the audit trail..."
                          className="w-full rounded-md border border-[#263042] bg-[#0c0f14] p-2 text-xs text-[#eef2f7]"
                        />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          data-testid="approve-action-btn"
                          disabled={submitting}
                          onClick={() => setConfirmDecision('APPROVE')}
                        >
                          <ShieldCheck className="h-4 w-4" />
                          Approve Exact Action
                        </Button>
                        <Button
                          variant="secondary"
                          data-testid="reject-action-btn"
                          disabled={submitting}
                          onClick={() => setConfirmDecision('REJECT')}
                          className="text-[#fda4af] hover:bg-[#f43f5e]/15"
                        >
                          <XCircle className="h-4 w-4" />
                          Reject Action
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {confirmDecision && detail && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm approval decision"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle>
                Confirm {confirmDecision === 'APPROVE' ? 'Approval' : 'Rejection'}
              </CardTitle>
              <CardDescription>
                This decision is durable, audited, and bound to digest{' '}
                <span className="font-mono-tech">{detail.proposalDigest.slice(0, 16)}…</span>
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 text-xs">
              <div className="rounded border border-[#263042] bg-[#0c0f14] p-3">
                <p className="font-mono-tech text-[#eef2f7]">{detail.operation}</p>
                <p className="font-mono-tech mt-1 text-[#94a3b8] break-all">{detail.destination}</p>
                <p className="mt-1 text-[#cbd5e1]">
                  Transport: <strong>{detail.transportMode.toUpperCase()}</strong>
                </p>
              </div>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => setConfirmDecision(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  data-testid="confirm-decision-btn"
                  disabled={submitting}
                  onClick={() => void handleSubmitDecision()}
                >
                  {submitting
                    ? 'Submitting...'
                    : confirmDecision === 'APPROVE'
                      ? 'Confirm Approve'
                      : 'Confirm Reject'}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </AppShell>
  );
}

export default function ApprovalsPage() {
  return (
    <Suspense
      fallback={
        <AppShell title="Approvals Inbox">
          <p className="text-xs text-[#94a3b8]">Loading approvals...</p>
        </AppShell>
      }
    >
      <ApprovalsPageInner />
    </Suspense>
  );
}
