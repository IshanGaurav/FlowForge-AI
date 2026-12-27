import { describe, expect, it } from 'vitest';
import { computeWorkflowDigest, validateWorkflowGraph } from '../index';

describe('validateWorkflowGraph (Kahn O(V+E))', () => {
  it('rejects empty graphs', () => {
    const result = validateWorkflowGraph({ schemaVersion: 1, nodes: [], edges: [] });
    expect(result.valid).toBe(false);
    expect(result.executableInCurrentPhase).toBe(false);
    expect(result.errors.some((e) => e.code === 'EMPTY_GRAPH')).toBe(true);
  });

  it('accepts a valid linear graph and produces deterministic topological order', () => {
    const result = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 't1', type: 'transform', config: { fields: { hello: 'world' } } },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 't1', port: 'default' },
        { from: 't1', to: 'end', port: 'default' },
      ],
    });
    expect(result.valid).toBe(true);
    expect(result.structureValid).toBe(true);
    expect(result.configValid).toBe(true);
    expect(result.executableInCurrentPhase).toBe(true);
    expect(result.unsupportedExecutionNodeTypes).toEqual([]);
    expect(result.topologicalOrder).toEqual(['start', 't1', 'end']);
  });

  it('requires explicit downstream targetActionNodeId binding on Phase 8 humanApproval nodes', () => {
    const unbound = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'approval',
          type: 'humanApproval',
          config: { summary: 'Approve external comment before posting.', expiryMinutes: 60 },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'approval', port: 'default' },
        { from: 'approval', to: 'end', port: 'default' },
      ],
    });
    expect(unbound.valid).toBe(false);
    expect(unbound.configValid).toBe(false);
    expect(unbound.errors.some((e) => e.code === 'MISSING_APPROVAL_TARGET_ACTION')).toBe(true);

    const bound = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'approval',
          type: 'humanApproval',
          config: {
            summary: 'Approve external comment before posting.',
            targetActionNodeId: 'comment',
            expiryMinutes: 60,
          },
        },
        {
          id: 'comment',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme',
            repo: 'demo',
            issueNumber: 1,
            commentBody: 'Hello reviewer',
          },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'approval', port: 'default' },
        { from: 'approval', to: 'comment', port: 'default' },
        { from: 'comment', to: 'end', port: 'default' },
      ],
    });
    expect(bound.valid).toBe(true);
    expect(bound.executableInCurrentPhase).toBe(true);
    expect(bound.unsupportedExecutionNodeTypes).toEqual([]);
  });

  it('accepts valid conditional fork and join graphs', () => {
    const result = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'cond',
          type: 'condition',
          config: { field: 'issue.state', operator: 'equals', value: 'open' },
        },
        { id: 'branch_a', type: 'transform', config: { fields: { branch: 'true' } } },
        { id: 'branch_b', type: 'transform', config: { fields: { branch: 'false' } } },
        { id: 'merge', type: 'join', config: { strategy: 'waitForAllActive' } },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'cond', port: 'default' },
        { from: 'cond', to: 'branch_a', port: 'true' },
        { from: 'cond', to: 'branch_b', port: 'false' },
        { from: 'branch_a', to: 'merge', port: 'default' },
        { from: 'branch_b', to: 'merge', port: 'default' },
        { from: 'merge', to: 'end', port: 'default' },
      ],
    });
    expect(result.valid).toBe(true);
    expect(result.topologicalOrder[0]).toBe('start');
    expect(result.topologicalOrder[result.topologicalOrder.length - 1]).toBe('end');
  });

  it('detects cycles and self-loops', () => {
    const cycleResult = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'a', type: 'transform', config: { fields: {} } },
        { id: 'b', type: 'transform', config: { fields: {} } },
      ],
      edges: [
        { from: 'start', to: 'a', port: 'default' },
        { from: 'a', to: 'b', port: 'default' },
        { from: 'b', to: 'a', port: 'default' },
      ],
    });
    expect(cycleResult.valid).toBe(false);
    expect(cycleResult.errors.some((e) => e.code === 'CYCLE_DETECTED')).toBe(true);

    const selfLoop = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'a', type: 'transform', config: { fields: {} } },
      ],
      edges: [
        { from: 'start', to: 'a', port: 'default' },
        { from: 'a', to: 'a', port: 'default' },
      ],
    });
    expect(selfLoop.errors.some((e) => e.code === 'SELF_LOOP')).toBe(true);
  });

  it('detects unreachable nodes, duplicate edges, invalid ports, and multiple triggers', () => {
    const result = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 't1', type: 'manualTrigger', config: {} },
        { id: 't2', type: 'manualTrigger', config: {} },
        { id: 'out', type: 'output', config: {} },
        { id: 'orphan', type: 'transform', config: { fields: {} } },
      ],
      edges: [
        { from: 't1', to: 'out', port: 'badPort' },
        { from: 't1', to: 'out', port: 'badPort' },
        { from: 'out', to: 'orphan', port: 'default' },
      ],
    });
    expect(result.valid).toBe(false);
    const codes = new Set(result.errors.map((e) => e.code));
    expect(codes.has('MULTIPLE_TRIGGERS')).toBe(true);
    expect(codes.has('INVALID_OUTPUT_PORT')).toBe(true);
    expect(codes.has('DUPLICATE_EDGE')).toBe(true);
  });

  it('flags unreachable nodes when a single valid trigger exists', () => {
    const result = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'end', type: 'output', config: {} },
        { id: 'island', type: 'transform', config: { fields: {} } },
      ],
      edges: [{ from: 'start', to: 'end', port: 'default' }],
    });
    expect(result.errors.some((e) => e.code === 'UNREACHABLE_NODE' && e.nodeId === 'island')).toBe(
      true,
    );
  });

  it('enforces graph size limits and rejects disallowed executable code expressions', () => {
    const oversized = validateWorkflowGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 't', type: 'transform', config: { fields: { x: 'eval("bad")' } } },
      ],
      edges: [{ from: 'start', to: 't', port: 'default' }],
    });
    expect(oversized.errors.some((e) => e.code === 'DISALLOWED_CODE_EXPRESSION')).toBe(true);

    const tooMany = validateWorkflowGraph(
      {
        schemaVersion: 1,
        nodes: [
          { id: 'start', type: 'manualTrigger', config: {} },
          { id: 'a', type: 'transform', config: { fields: {} } },
          { id: 'b', type: 'output', config: {} },
        ],
        edges: [
          { from: 'start', to: 'a', port: 'default' },
          { from: 'a', to: 'b', port: 'default' },
        ],
      },
      { maxNodes: 2 },
    );
    expect(tooMany.errors.some((e) => e.code === 'TOO_MANY_NODES')).toBe(true);
  });

  it('computes identical SHA-256 digests regardless of object key order', () => {
    const digestA = computeWorkflowDigest({ b: 1, a: { z: true, y: 2 } });
    const digestB = computeWorkflowDigest({ a: { y: 2, z: true }, b: 1 });
    expect(digestA).toHaveLength(64);
    expect(digestA).toBe(digestB);
  });
});
