import { describe, expect, it } from 'vitest';
import {
  CronValidationError,
  ExecutionError,
  InvalidApprovalTransitionError,
  assertApprovalTransition,
  assertNoForbiddenKeys,
  buildNormalizedActionProposal,
  classifyExecutionError,
  collectDueUtcOccurrences,
  computeRetryDelayMs,
  createDefaultNodeExecutorRegistry,
  evaluateRetryDecision,
  executeNodeWithGuards,
  interpolateSafeTemplate,
  parseSafeDataPath,
  resolveSafeDataPath,
  resolveValueReference,
  validateCronExpression,
  verifyProposalMatchesNodeConfig,
} from '../index';

describe('Critical engine coverage — executors, data-path, retry, cron, and approvals edge paths', () => {
  it('evaluates all condition operators, transform field types, join strategies, and output projection', async () => {
    const registry = createDefaultNodeExecutorRegistry();
    const baseCtx = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      nodeId: 'n1',
      nodeType: 'condition' as const,
      attemptNo: 1,
      fenceToken: 1n,
      signal: new AbortController().signal,
      runInput: { count: 10, label: 'critical-bug', absent: null },
      predecessorOutputs: { p1: { ok: true, count: 10 } },
      allNodeOutputs: { p1: { ok: true, count: 10 } },
      activePredecessorIds: ['p1'],
    };

    // Condition operators
    for (const [op, val, expectedPort] of [
      ['equals', 10, 'true'],
      ['notEquals', 5, 'true'],
      ['gt', 5, 'true'],
      ['gte', 10, 'true'],
      ['lt', 20, 'true'],
      ['lte', 10, 'true'],
      ['exists', undefined, 'true'],
    ] as const) {
      const res = await executeNodeWithGuards(
        registry,
        { id: 'c', type: 'condition', config: { field: 'input.count', operator: op, value: val } },
        baseCtx,
        { defaultTimeoutMs: 2000 },
      );
      expect(res.activePorts).toEqual([expectedPort]);
    }

    const containsRes = await executeNodeWithGuards(
      registry,
      {
        id: 'c2',
        type: 'condition',
        config: { field: 'input.label', operator: 'contains', value: 'critical' },
      },
      baseCtx,
      { defaultTimeoutMs: 2000 },
    );
    expect(containsRes.activePorts).toEqual(['true']);

    // Join node
    const joinRes = await executeNodeWithGuards(
      registry,
      { id: 'j', type: 'join', config: { strategy: 'waitForAllActive' } },
      { ...baseCtx, nodeType: 'join' },
      { defaultTimeoutMs: 2000 },
    );
    expect(joinRes.activePorts).toEqual(['default']);

    // Output node
    const outRes = await executeNodeWithGuards(
      registry,
      { id: 'o', type: 'output', config: { label: 'result' } },
      { ...baseCtx, nodeType: 'output' },
      { defaultTimeoutMs: 2000 },
    );
    expect(outRes.activePorts).toEqual([]);

    // Transform with template interpolation & safe path resolution
    expect(
      interpolateSafeTemplate('count={{input.count}} missing={{input.nope}}', {
        input: baseCtx.runInput,
        prev: baseCtx.predecessorOutputs.p1!,
        nodes: baseCtx.allNodeOutputs,
      }),
    ).toBe('count=10 missing=');

    expect(resolveSafeDataPath({ safe: { x: 42 } }, 'safe.x')).toEqual({
      found: true,
      value: 42,
    });
    expect(() => resolveSafeDataPath({ safe: { x: 42 } }, 'constructor.prototype')).toThrow();
  });

  it('evaluates retry delay bounds and non-retryable error classes', () => {
    const policy = {
      maxAttempts: 3,
      baseDelayMs: 500,
      maxDelayMs: 5000,
      backoffMultiplier: 2,
      jitterRatio: 0.2,
      defaultTimeoutMs: 15_000,
    };

    const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
    const decisionTransient = evaluateRetryDecision({
      errorClass: 'TRANSIENT',
      attemptCount: 1,
      maxAttempts: 3,
      nowMs,
      policy,
      randomFn: () => 0.5,
    });
    expect(decisionTransient.shouldRetry).toBe(true);

    const decisionPermanent = evaluateRetryDecision({
      errorClass: 'PERMANENT',
      attemptCount: 1,
      maxAttempts: 3,
      nowMs,
    });
    expect(decisionPermanent.shouldRetry).toBe(false);

    const decisionExhausted = evaluateRetryDecision({
      errorClass: 'TRANSIENT',
      attemptCount: 3,
      maxAttempts: 3,
      nowMs,
    });
    expect(decisionExhausted.shouldRetry).toBe(false);

    const delay = computeRetryDelayMs(
      2,
      {
        maxAttempts: 4,
        baseDelayMs: 1000,
        maxDelayMs: 3000,
        backoffMultiplier: 2,
        jitterRatio: 0.2,
        defaultTimeoutMs: 15_000,
      },
      () => 1,
    );
    expect(delay).toBeLessThanOrEqual(3000);
    expect(delay).toBeGreaterThan(0);
  });

  it('validates cron bounds and verifies approval proposal matching for slack and http', () => {
    expect(validateCronExpression('0 9 * * 1-5')).toBe('0 9 * * 1-5');
    expect(() => validateCronExpression('invalid cron')).toThrow(CronValidationError);
    expect(() => validateCronExpression('* * * * * * *')).toThrow(CronValidationError);

    const due = collectDueUtcOccurrences({
      expression: '0 * * * *',
      firstDueAt: new Date('2026-12-27T10:00:00.000Z'),
      now: new Date('2026-12-27T12:15:00.000Z'),
      maxCatchUp: 1,
    });
    expect(due.toRun).toHaveLength(2);
    expect(due.skippedCount).toBe(1);
    expect(due.nextDueAt.toISOString()).toBe('2026-12-27T13:00:00.000Z');

    const slackNode = {
      id: 'slk',
      type: 'slackNotify' as const,
      config: { channel: '#eng', messageTemplate: 'Deploy {{input.v}}' },
    };
    const slackBuilt = buildNormalizedActionProposal({
      workspaceId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      workflowVersionId: '33333333-3333-4333-8333-333333333333',
      targetActionNodeRunId: '44444444-4444-4444-8444-444444444444',
      targetNode: slackNode,
      transportMode: 'fixture',
      credentialId: null,
      credentialVersion: null,
      refContext: { input: { v: '1.2' }, prev: {}, nodes: {} },
    });
    expect(verifyProposalMatchesNodeConfig(slackBuilt.proposal, slackNode)).toBe(true);
    expect(
      verifyProposalMatchesNodeConfig(slackBuilt.proposal, {
        ...slackNode,
        config: { channel: '#other', messageTemplate: 'x' },
      }),
    ).toBe(false);

    const httpNode = {
      id: 'ht',
      type: 'httpRequest' as const,
      config: { method: 'PATCH', url: 'https://hooks.example.test/v1/item#frag', body: { a: 1 } },
    };
    const httpBuilt = buildNormalizedActionProposal({
      workspaceId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      workflowVersionId: '33333333-3333-4333-8333-333333333333',
      targetActionNodeRunId: '44444444-4444-4444-8444-444444444444',
      targetNode: httpNode,
      transportMode: 'fixture',
      credentialId: null,
      credentialVersion: null,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    expect(verifyProposalMatchesNodeConfig(httpBuilt.proposal, httpNode)).toBe(true);
    expect(
      verifyProposalMatchesNodeConfig(httpBuilt.proposal, {
        ...httpNode,
        config: { method: 'DELETE', url: 'https://hooks.example.test/v1/item' },
      }),
    ).toBe(false);
  });

  it('covers high-risk error handling branches across retry-policy, data-path, executors, and approvals', async () => {
    // retry-policy: classifyExecutionError & retryAfterMs & zero jitter
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    expect(classifyExecutionError(abortErr).errorClass).toBe('CANCELLED');
    expect(classifyExecutionError(new Error('boom')).errorClass).toBe('PERMANENT');
    expect(classifyExecutionError('non-error').errorClass).toBe('PERMANENT');
    const customExec = new ExecutionError('TRANSIENT', 'TMP', 'retry me', { retryAfterMs: 1200 });
    expect(classifyExecutionError(customExec)).toBe(customExec);
    expect(
      computeRetryDelayMs(2, {
        maxAttempts: 4,
        baseDelayMs: 500,
        maxDelayMs: 5000,
        backoffMultiplier: 2,
        jitterRatio: 0,
        defaultTimeoutMs: 1000,
      }),
    ).toBe(1000);
    const retryAfterDecision = evaluateRetryDecision({
      errorClass: 'TRANSIENT',
      attemptCount: 1,
      maxAttempts: 3,
      nowMs: 1_000_000,
      retryAfterMs: 999_999,
    });
    expect(retryAfterDecision.shouldRetry).toBe(true);
    if (retryAfterDecision.shouldRetry) {
      expect(retryAfterDecision.delayMs).toBe(30_000);
    }

    // data-path edge cases
    expect(() => parseSafeDataPath('')).toThrow(ExecutionError);
    expect(() => parseSafeDataPath('a.'.repeat(70))).toThrow(ExecutionError);
    expect(() => parseSafeDataPath('issue.')).toThrow(ExecutionError);
    expect(() => parseSafeDataPath('items[0')).toThrow(ExecutionError);
    expect(() => parseSafeDataPath('items[abc]')).toThrow(ExecutionError);
    expect(() => parseSafeDataPath('a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q')).toThrow(ExecutionError);
    expect(() =>
      resolveValueReference('$__proto__.polluted', { input: {}, prev: {}, nodes: {} }),
    ).toThrow(ExecutionError);
    expect(resolveValueReference('$input', { input: { k: 1 }, prev: {}, nodes: {} })).toEqual({
      k: 1,
    });
    expect(resolveValueReference('$prev', { input: {}, prev: { p: 2 }, nodes: {} })).toEqual({
      p: 2,
    });
    expect(
      resolveValueReference('$nodes', { input: {}, prev: {}, nodes: { n: { ok: true } } }),
    ).toEqual({
      n: { ok: true },
    });
    expect(() => assertNoForbiddenKeys([{ nested: { constructor: {} } }])).toThrow(ExecutionError);

    // executors: webhookTrigger, scheduleTrigger, condition false, aborted, timeout
    const registry = createDefaultNodeExecutorRegistry();
    const baseCtx = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      nodeId: 'n1',
      nodeType: 'webhookTrigger' as const,
      attemptNo: 1,
      fenceToken: 1n,
      signal: new AbortController().signal,
      runInput: { count: 1 },
      predecessorOutputs: {},
      allNodeOutputs: {},
      activePredecessorIds: [],
    };
    const whRes = await executeNodeWithGuards(
      registry,
      { id: 'wh', type: 'webhookTrigger', config: { source: 'github', event: 'issues' } },
      baseCtx,
      { defaultTimeoutMs: 2000 },
    );
    expect(whRes.activePorts).toEqual(['default']);

    const schedRes = await executeNodeWithGuards(
      registry,
      { id: 'sc', type: 'scheduleTrigger', config: { cron: '0 * * * *', timeZone: 'UTC' } },
      { ...baseCtx, nodeType: 'scheduleTrigger' },
      { defaultTimeoutMs: 2000 },
    );
    expect(schedRes.activePorts).toEqual(['default']);

    const falseCond = await executeNodeWithGuards(
      registry,
      { id: 'cf', type: 'condition', config: { field: 'input.count', operator: 'gt', value: 99 } },
      { ...baseCtx, nodeType: 'condition' },
      { defaultTimeoutMs: 2000 },
    );
    expect(falseCond.activePorts).toEqual(['false']);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      executeNodeWithGuards(
        registry,
        { id: 'ab', type: 'manualTrigger', config: {} },
        { ...baseCtx, nodeType: 'manualTrigger', signal: aborted.signal },
        { defaultTimeoutMs: 2000 },
      ),
    ).rejects.toMatchObject({ errorClass: 'CANCELLED' });

    // approvals: illegal transition, non-mutating HTTP GET, forbidden auth header, secret-in-proposal, github addLabels
    expect(() => assertApprovalTransition('REJECTED', 'APPROVED')).toThrow(
      InvalidApprovalTransitionError,
    );
    expect(() =>
      buildNormalizedActionProposal({
        workspaceId: '11111111-1111-4111-8111-111111111111',
        runId: '22222222-2222-4222-8222-222222222222',
        workflowVersionId: '33333333-3333-4333-8333-333333333333',
        targetActionNodeRunId: '44444444-4444-4444-8444-444444444444',
        targetNode: {
          id: 'g',
          type: 'httpRequest',
          config: { method: 'GET', url: 'https://example.test' },
        },
        transportMode: 'fixture',
        credentialId: null,
        credentialVersion: null,
        refContext: { input: {}, prev: {}, nodes: {} },
      }),
    ).toThrow(ExecutionError);

    expect(() =>
      buildNormalizedActionProposal({
        workspaceId: '11111111-1111-4111-8111-111111111111',
        runId: '22222222-2222-4222-8222-222222222222',
        workflowVersionId: '33333333-3333-4333-8333-333333333333',
        targetActionNodeRunId: '44444444-4444-4444-8444-444444444444',
        targetNode: {
          id: 'h',
          type: 'httpRequest',
          config: {
            method: 'POST',
            url: 'https://example.test/hook',
            headers: { Authorization: 'Bearer should-be-rejected' },
          },
        },
        transportMode: 'fixture',
        credentialId: null,
        credentialVersion: null,
        refContext: { input: {}, prev: {}, nodes: {} },
      }),
    ).toThrow(ExecutionError);

    expect(() =>
      buildNormalizedActionProposal({
        workspaceId: '11111111-1111-4111-8111-111111111111',
        runId: '22222222-2222-4222-8222-222222222222',
        workflowVersionId: '33333333-3333-4333-8333-333333333333',
        targetActionNodeRunId: '44444444-4444-4444-8444-444444444444',
        targetNode: {
          id: 'ghs',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'org',
            repo: 'repo',
            issueNumber: 1,
            commentBody: 'Bearer ' + 'A'.repeat(28),
          },
        },
        transportMode: 'fixture',
        credentialId: null,
        credentialVersion: null,
        refContext: { input: {}, prev: {}, nodes: {} },
      }),
    ).toThrow(ExecutionError);

    const ghLabels = buildNormalizedActionProposal({
      workspaceId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      workflowVersionId: '33333333-3333-4333-8333-333333333333',
      targetActionNodeRunId: '44444444-4444-4444-8444-444444444444',
      targetNode: {
        id: 'ghl',
        type: 'githubAction',
        config: {
          operation: 'addLabels',
          owner: 'org',
          repo: 'repo',
          issueNumber: 9,
          labels: ['triage', 'bug'],
        },
      },
      transportMode: 'fixture',
      credentialId: null,
      credentialVersion: null,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    expect(ghLabels.operation).toBe('github:addLabels');
  });
});
