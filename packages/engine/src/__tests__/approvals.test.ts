import { describe, expect, it } from 'vitest';
import {
  WORKFLOW_TEMPLATES,
  hasWorkspacePermission,
  type WorkflowNode,
} from '@flowforge/contracts';
import {
  InvalidApprovalTransitionError,
  assertApprovalTransition,
  buildApprovalTargetMap,
  buildNormalizedActionProposal,
  canTransitionApproval,
  computeProposalDigest,
  evaluateWorkflowRunFinalStatus,
  evaluateWorkflowRunNonTerminalStatus,
  isTerminalApprovalStatus,
  resolveAfterApprovalSkipped,
  resolveAfterNodeSuccess,
  validateWorkflowGraph,
  verifyProposalMatchesNodeConfig,
} from '../index';

const BASE_IDS = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  runId: '22222222-2222-4222-8222-222222222222',
  workflowVersionId: '33333333-3333-4333-8333-333333333333',
  targetActionNodeRunId: '44444444-4444-4444-8444-444444444444',
  credentialId: '55555555-5555-4555-8555-555555555555',
};

describe('Phase 8 Exact-Action Approvals, Digest, State Machine & DAG Validation (unit)', () => {
  it('enforces explicit legal and illegal approval state transitions', () => {
    expect(canTransitionApproval('PENDING', 'APPROVED')).toBe(true);
    expect(canTransitionApproval('PENDING', 'REJECTED')).toBe(true);
    expect(canTransitionApproval('PENDING', 'EXPIRED')).toBe(true);
    expect(canTransitionApproval('PENDING', 'CANCELLED')).toBe(true);
    expect(canTransitionApproval('PENDING', 'INVALIDATED')).toBe(true);
    expect(canTransitionApproval('APPROVED', 'INVALIDATED')).toBe(true);

    // Original approved decisions cannot be rewritten into rejected/pending/expired/cancelled.
    expect(canTransitionApproval('APPROVED', 'REJECTED')).toBe(false);
    expect(canTransitionApproval('APPROVED', 'PENDING')).toBe(false);
    expect(canTransitionApproval('APPROVED', 'EXPIRED')).toBe(false);
    expect(canTransitionApproval('REJECTED', 'APPROVED')).toBe(false);
    expect(canTransitionApproval('EXPIRED', 'APPROVED')).toBe(false);
    expect(canTransitionApproval('CANCELLED', 'APPROVED')).toBe(false);
    expect(canTransitionApproval('INVALIDATED', 'APPROVED')).toBe(false);

    expect(isTerminalApprovalStatus('APPROVED')).toBe(false);
    expect(isTerminalApprovalStatus('REJECTED')).toBe(true);
    expect(isTerminalApprovalStatus('EXPIRED')).toBe(true);
    expect(isTerminalApprovalStatus('CANCELLED')).toBe(true);
    expect(isTerminalApprovalStatus('INVALIDATED')).toBe(true);

    expect(() => assertApprovalTransition('REJECTED', 'APPROVED')).toThrow(
      InvalidApprovalTransitionError,
    );
  });

  it('produces deterministic canonical digests sensitive to payload, destination, and credential changes', () => {
    const node: WorkflowNode = {
      id: 'post_comment',
      type: 'githubAction',
      config: {
        operation: 'addComment',
        owner: 'acme-org',
        repo: 'flowforge-demo',
        issueNumber: 42,
        credentialRef: BASE_IDS.credentialId,
        commentBody: 'Proposed triage note: {{prev.note}}',
      },
    };

    const a = buildNormalizedActionProposal({
      ...BASE_IDS,
      targetNode: node,
      transportMode: 'fixture',
      credentialVersion: 1,
      refContext: { input: {}, prev: { note: 'Confirmed bug' }, nodes: {} },
    });
    const b = buildNormalizedActionProposal({
      ...BASE_IDS,
      targetNode: node,
      transportMode: 'fixture',
      credentialVersion: 1,
      refContext: { input: {}, prev: { note: 'Confirmed bug' }, nodes: {} },
    });
    const changedContent = buildNormalizedActionProposal({
      ...BASE_IDS,
      targetNode: node,
      transportMode: 'fixture',
      credentialVersion: 1,
      refContext: { input: {}, prev: { note: 'Different note!' }, nodes: {} },
    });
    const changedCredVersion = buildNormalizedActionProposal({
      ...BASE_IDS,
      targetNode: node,
      transportMode: 'fixture',
      credentialVersion: 2,
      refContext: { input: {}, prev: { note: 'Confirmed bug' }, nodes: {} },
    });
    const changedDest = buildNormalizedActionProposal({
      ...BASE_IDS,
      targetNode: { ...node, config: { ...node.config, issueNumber: 99 } },
      transportMode: 'fixture',
      credentialVersion: 1,
      refContext: { input: {}, prev: { note: 'Confirmed bug' }, nodes: {} },
    });

    expect(a.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(a.digest).toBe(b.digest);
    expect(a.digest).not.toBe(changedContent.digest);
    expect(a.digest).not.toBe(changedCredVersion.digest);
    expect(a.digest).not.toBe(changedDest.digest);
    expect(computeProposalDigest(a.proposal)).toBe(a.digest);
    expect(verifyProposalMatchesNodeConfig(a.proposal, node)).toBe(true);
    expect(
      verifyProposalMatchesNodeConfig(a.proposal, {
        ...node,
        config: { ...node.config, issueNumber: 99 },
      }),
    ).toBe(false);
  });

  it('normalizes sorted GitHub labels, neutralizes Slack broadcast mentions, and sorts HTTP headers', () => {
    const labelNode: WorkflowNode = {
      id: 'label_it',
      type: 'githubAction',
      config: {
        operation: 'addLabels',
        owner: 'acme',
        repo: 'demo',
        issueNumber: 7,
        labels: ['bug', 'triage', 'bug'],
      },
    };
    const l1 = buildNormalizedActionProposal({
      ...BASE_IDS,
      targetNode: labelNode,
      transportMode: 'fixture',
      credentialId: null,
      credentialVersion: null,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    expect(l1.proposal.operation).toBe('github:addLabels');
    if (l1.proposal.operation === 'github:addLabels') {
      expect(l1.proposal.labels).toEqual(['bug', 'triage']);
    }

    const slackNode: WorkflowNode = {
      id: 'slack_msg',
      type: 'slackNotify',
      config: { channel: '#ops', messageTemplate: 'Alert <!channel> @here issue #7' },
    };
    const s1 = buildNormalizedActionProposal({
      ...BASE_IDS,
      targetNode: slackNode,
      transportMode: 'fixture',
      credentialId: null,
      credentialVersion: null,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    expect(s1.proposal.operation).toBe('slack:notify');
    if (s1.proposal.operation === 'slack:notify') {
      expect(s1.proposal.text).not.toContain('<!channel>');
      expect(s1.proposal.text).toContain('[channel disabled]');
    }

    const httpNode: WorkflowNode = {
      id: 'http_post',
      type: 'httpRequest',
      config: {
        method: 'POST',
        url: 'https://api.example.com/v1/items#ignored-fragment',
        headers: { 'X-Custom-B': '2', 'X-Custom-A': '1' },
        body: { z: 1, a: 2 },
      },
    };
    const h1 = buildNormalizedActionProposal({
      ...BASE_IDS,
      targetNode: httpNode,
      transportMode: 'fixture',
      credentialId: null,
      credentialVersion: null,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    expect(h1.proposal.destination).toBe('POST https://api.example.com/v1/items');
  });

  it('blocks proposals containing forbidden auth headers or secret values instead of redacting silently', () => {
    const authHeaderNode: WorkflowNode = {
      id: 'http_bad',
      type: 'httpRequest',
      config: {
        method: 'POST',
        url: 'https://api.example.com/hook',
        headers: { Authorization: ['Bearer', ' ', 'synth', '0'.repeat(24)].join('') },
      },
    };
    expect(() =>
      buildNormalizedActionProposal({
        ...BASE_IDS,
        targetNode: authHeaderNode,
        transportMode: 'fixture',
        credentialId: null,
        credentialVersion: null,
        refContext: { input: {}, prev: {}, nodes: {} },
      }),
    ).toThrow(/forbidden/i);

    const syntheticLeak = ['AI', 'za', 'UnitTestSecretBlock', '0'.repeat(16)].join('');
    const leakyCommentNode: WorkflowNode = {
      id: 'gh_bad',
      type: 'githubAction',
      config: {
        operation: 'addComment',
        owner: 'acme',
        repo: 'demo',
        issueNumber: 1,
        commentBody: `Oops key=${syntheticLeak}`,
      },
    };
    expect(() =>
      buildNormalizedActionProposal({
        ...BASE_IDS,
        targetNode: leakyCommentNode,
        transportMode: 'fixture',
        credentialId: null,
        credentialVersion: null,
        refContext: { input: {}, prev: {}, nodes: {} },
      }),
    ).toThrow(/sensitive|secret/i);
  });

  it('validates approval binding rules, RBAC permissions, run pause/resume, and skip-target joins', () => {
    expect(hasWorkspacePermission('OWNER', 'approvals:decide')).toBe(true);
    expect(hasWorkspacePermission('APPROVER', 'approvals:decide')).toBe(true);
    expect(hasWorkspacePermission('EDITOR', 'approvals:decide')).toBe(false);
    expect(hasWorkspacePermission('VIEWER', 'approvals:decide')).toBe(false);

    // Non-mutation target rejected
    const badTarget = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'appr',
          type: 'humanApproval',
          config: { summary: 'Approve tx', targetActionNodeId: 'tx' },
        },
        { id: 'tx', type: 'transform', config: { fields: { ok: true } } },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'appr', port: 'default' },
        { from: 'appr', to: 'tx', port: 'default' },
        { from: 'tx', to: 'end', port: 'default' },
      ],
    });
    expect(badTarget.valid).toBe(false);
    expect(badTarget.errors.some((e) => e.code === 'APPROVAL_TARGET_NOT_MUTATION')).toBe(true);

    // Target not downstream rejected
    const notDownstream = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'appr',
          type: 'humanApproval',
          config: { summary: 'Approve action', targetActionNodeId: 'act' },
        },
        {
          id: 'act',
          type: 'githubAction',
          config: { operation: 'addComment', owner: 'acme', repo: 'demo', commentBody: 'hi' },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'appr', port: 'default' },
        { from: 'start', to: 'act', port: 'default' },
        { from: 'appr', to: 'end', port: 'default' },
        { from: 'act', to: 'end', port: 'default' },
      ],
    });
    expect(notDownstream.valid).toBe(false);
    expect(notDownstream.errors.some((e) => e.code === 'APPROVAL_TARGET_NOT_DOWNSTREAM')).toBe(
      true,
    );

    // Governed template validates cleanly
    const tpl = WORKFLOW_TEMPLATES.find((t) => t.id === 'governed-ai-github-issue-triage');
    expect(tpl).toBeDefined();
    expect(validateWorkflowGraph(tpl!.definition).valid).toBe(true);

    // Non-terminal run pauses ONLY when zero active work remains
    expect(
      evaluateWorkflowRunNonTerminalStatus({
        currentRunStatus: 'RUNNING',
        stopReason: null,
        nodeStatuses: ['SUCCEEDED', 'WAITING_APPROVAL', 'RUNNING'],
      }),
    ).toBeNull();
    expect(
      evaluateWorkflowRunNonTerminalStatus({
        currentRunStatus: 'RUNNING',
        stopReason: null,
        nodeStatuses: ['SUCCEEDED', 'WAITING_APPROVAL', 'PENDING'],
      }),
    ).toBe('WAITING_APPROVAL');
    expect(
      evaluateWorkflowRunFinalStatus({
        currentRunStatus: 'WAITING_APPROVAL',
        stopReason: 'APPROVAL_EXPIRED',
        nodeStatuses: ['SUCCEEDED', 'FAILED', 'CANCELLED'],
      }),
    ).toBe('FAILED');

    // skip_target unblocks downstream join cleanly without deadlock
    const skipRes = resolveAfterApprovalSkipped({
      nodes: [
        { nodeId: 'start', status: 'SUCCEEDED' },
        { nodeId: 'appr', status: 'SKIPPED' },
        { nodeId: 'act', status: 'PENDING' },
        { nodeId: 'parallel', status: 'SUCCEEDED' },
        { nodeId: 'join', status: 'PENDING' },
      ],
      edges: [
        { fromNodeId: 'appr', toNodeId: 'act', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'act', toNodeId: 'join', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'parallel', toNodeId: 'join', port: 'default', state: 'ACTIVE' },
      ],
      approvalNodeId: 'appr',
      runStopActive: false,
    });
    expect(skipRes.newlySkippedNodeIds).toEqual(['act']);
    expect(skipRes.newlyReadyNodeIds).toEqual(['join']);
  });

  it('prevents multi-inbound-path bypass when approval is pending, skipped by condition, or rejected', () => {
    const def = {
      schemaVersion: 1 as const,
      nodes: [
        { id: 'start', type: 'manualTrigger' as const, config: {} },
        {
          id: 'cond',
          type: 'condition' as const,
          config: { path: 'input.flag', operator: 'eq', value: true },
        },
        { id: 'fast', type: 'transform' as const, config: { fields: { ok: true } } },
        {
          id: 'appr',
          type: 'humanApproval' as const,
          config: {
            summary: 'Approve action',
            targetActionNodeId: 'act',
            rejectionBehavior: 'skip_target' as const,
          },
        },
        {
          id: 'act',
          type: 'githubAction' as const,
          config: {
            operation: 'addComment' as const,
            owner: 'a',
            repo: 'b',
            issueNumber: 1,
            commentBody: 'hi',
          },
        },
        {
          id: 'join_end',
          type: 'join' as const,
          config: { strategy: 'waitForAllActive' as const },
        },
      ],
      edges: [
        { from: 'start', to: 'cond', port: 'default' },
        { from: 'start', to: 'fast', port: 'default' },
        { from: 'cond', to: 'appr', port: 'true' },
        { from: 'fast', to: 'act', port: 'default' },
        { from: 'appr', to: 'act', port: 'default' },
        { from: 'fast', to: 'join_end', port: 'default' },
        { from: 'act', to: 'join_end', port: 'default' },
      ],
    };
    const targetMap = buildApprovalTargetMap(def);
    expect(targetMap.get('appr')).toBe('act');

    // 1. fast branch completes BEFORE approval -> act must stay PENDING (never READY prematurely!)
    const afterFast = resolveAfterNodeSuccess({
      nodes: [
        { nodeId: 'start', status: 'SUCCEEDED' },
        { nodeId: 'cond', status: 'PENDING' },
        { nodeId: 'fast', status: 'SUCCEEDED' },
        { nodeId: 'appr', status: 'PENDING' },
        { nodeId: 'act', status: 'PENDING' },
        { nodeId: 'join_end', status: 'PENDING' },
      ],
      edges: [
        { fromNodeId: 'start', toNodeId: 'cond', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'start', toNodeId: 'fast', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'cond', toNodeId: 'appr', port: 'true', state: 'UNRESOLVED' },
        { fromNodeId: 'fast', toNodeId: 'act', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'appr', toNodeId: 'act', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'fast', toNodeId: 'join_end', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'act', toNodeId: 'join_end', port: 'default', state: 'UNRESOLVED' },
      ],
      completedNodeId: 'fast',
      activePorts: ['default'],
      runStopActive: false,
      approvalTargetByApprovalNode: targetMap,
    });
    expect(afterFast.newlyReadyNodeIds).toEqual([]);

    // 2. cond takes 'false' branch -> appr is SKIPPED while fast -> act is ACTIVE.
    //    act MUST be forcibly SKIPPED (NOT READY!) and join_end becomes READY without deadlock!
    const afterCondFalse = resolveAfterNodeSuccess({
      nodes: [
        { nodeId: 'start', status: 'SUCCEEDED' },
        { nodeId: 'cond', status: 'SUCCEEDED' },
        { nodeId: 'fast', status: 'SUCCEEDED' },
        { nodeId: 'appr', status: 'PENDING' },
        { nodeId: 'act', status: 'PENDING' },
        { nodeId: 'join_end', status: 'PENDING' },
      ],
      edges: [
        { fromNodeId: 'start', toNodeId: 'cond', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'start', toNodeId: 'fast', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'cond', toNodeId: 'appr', port: 'true', state: 'UNRESOLVED' },
        { fromNodeId: 'fast', toNodeId: 'act', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'appr', toNodeId: 'act', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'fast', toNodeId: 'join_end', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'act', toNodeId: 'join_end', port: 'default', state: 'UNRESOLVED' },
      ],
      completedNodeId: 'cond',
      activePorts: ['false'],
      runStopActive: false,
      approvalTargetByApprovalNode: targetMap,
    });
    expect(afterCondFalse.newlySkippedNodeIds).toEqual(['act', 'appr']);
    expect(afterCondFalse.newlyReadyNodeIds).toEqual(['join_end']);

    // 3. Explicit rejection via resolveAfterApprovalSkipped with active parallel fast -> act
    const afterReject = resolveAfterApprovalSkipped({
      nodes: [
        { nodeId: 'start', status: 'SUCCEEDED' },
        { nodeId: 'fast', status: 'SUCCEEDED' },
        { nodeId: 'appr', status: 'WAITING_APPROVAL' },
        { nodeId: 'act', status: 'PENDING' },
        { nodeId: 'join_end', status: 'PENDING' },
      ],
      edges: [
        { fromNodeId: 'fast', toNodeId: 'act', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'appr', toNodeId: 'act', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'fast', toNodeId: 'join_end', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'act', toNodeId: 'join_end', port: 'default', state: 'UNRESOLVED' },
      ],
      approvalNodeId: 'appr',
      runStopActive: false,
      approvalTargetByApprovalNode: targetMap,
    });
    expect(afterReject.newlySkippedNodeIds).toEqual(['act']);
    expect(afterReject.newlyReadyNodeIds).toEqual(['join_end']);
  });
});
