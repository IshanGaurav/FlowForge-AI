import { describe, expect, it } from 'vitest';
import {
  initializeRunGraph,
  planCooperativeCancellation,
  planFailureStop,
  resolveAfterNodeSuccess,
} from '../runtime-resolver';

describe('runtime DAG dependency resolver', () => {
  it('initializes trigger READY and all others PENDING with UNRESOLVED edges', () => {
    const init = initializeRunGraph({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        { id: 'step', type: 'transform', config: { fields: { ok: true } } },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'step', port: 'default' },
        { from: 'step', to: 'end', port: 'default' },
      ],
    });

    expect(init.triggerNodeId).toBe('start');
    expect(init.nodes.find((n) => n.nodeId === 'start')?.status).toBe('READY');
    expect(init.nodes.find((n) => n.nodeId === 'step')?.status).toBe('PENDING');
    expect(init.nodes.find((n) => n.nodeId === 'end')?.status).toBe('PENDING');
    expect(init.edges.every((e) => e.state === 'UNRESOLVED')).toBe(true);
  });

  it('propagates conditional true/false branches and resolves join only when all inbound edges resolve', () => {
    const nodes = [
      { nodeId: 'start', status: 'SUCCEEDED' as const },
      { nodeId: 'cond', status: 'SUCCEEDED' as const },
      { nodeId: 'yes', status: 'PENDING' as const },
      { nodeId: 'no', status: 'PENDING' as const },
      { nodeId: 'join', status: 'PENDING' as const },
      { nodeId: 'out', status: 'PENDING' as const },
    ];
    const edges = [
      { fromNodeId: 'start', toNodeId: 'cond', port: 'default', state: 'ACTIVE' as const },
      { fromNodeId: 'cond', toNodeId: 'yes', port: 'true', state: 'UNRESOLVED' as const },
      { fromNodeId: 'cond', toNodeId: 'no', port: 'false', state: 'UNRESOLVED' as const },
      { fromNodeId: 'yes', toNodeId: 'join', port: 'default', state: 'UNRESOLVED' as const },
      { fromNodeId: 'no', toNodeId: 'join', port: 'default', state: 'UNRESOLVED' as const },
      { fromNodeId: 'join', toNodeId: 'out', port: 'default', state: 'UNRESOLVED' as const },
    ];

    const afterCond = resolveAfterNodeSuccess({
      nodes,
      edges,
      completedNodeId: 'cond',
      activePorts: ['true'],
      runStopActive: false,
    });

    expect(afterCond.newlyReadyNodeIds).toEqual(['yes']);
    expect(afterCond.newlySkippedNodeIds).toEqual(['no']);
    expect(afterCond.edgeUpdates).toContainEqual({
      fromNodeId: 'cond',
      toNodeId: 'yes',
      port: 'true',
      state: 'ACTIVE',
    });
    expect(afterCond.edgeUpdates).toContainEqual({
      fromNodeId: 'cond',
      toNodeId: 'no',
      port: 'false',
      state: 'INACTIVE',
    });
    // Because `no` was skipped, its outgoing edge to `join` is also marked INACTIVE.
    expect(afterCond.edgeUpdates).toContainEqual({
      fromNodeId: 'no',
      toNodeId: 'join',
      port: 'default',
      state: 'INACTIVE',
    });

    // Now simulate `yes` succeeding -> `join` becomes READY.
    const afterYes = resolveAfterNodeSuccess({
      nodes: [
        { nodeId: 'start', status: 'SUCCEEDED' },
        { nodeId: 'cond', status: 'SUCCEEDED' },
        { nodeId: 'yes', status: 'SUCCEEDED' },
        { nodeId: 'no', status: 'SKIPPED' },
        { nodeId: 'join', status: 'PENDING' },
        { nodeId: 'out', status: 'PENDING' },
      ],
      edges: [
        { fromNodeId: 'start', toNodeId: 'cond', port: 'default', state: 'ACTIVE' },
        { fromNodeId: 'cond', toNodeId: 'yes', port: 'true', state: 'ACTIVE' },
        { fromNodeId: 'cond', toNodeId: 'no', port: 'false', state: 'INACTIVE' },
        { fromNodeId: 'yes', toNodeId: 'join', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'no', toNodeId: 'join', port: 'default', state: 'INACTIVE' },
        { fromNodeId: 'join', toNodeId: 'out', port: 'default', state: 'UNRESOLVED' },
      ],
      completedNodeId: 'yes',
      activePorts: ['default'],
      runStopActive: false,
    });

    expect(afterYes.newlyReadyNodeIds).toEqual(['join']);
    expect(afterYes.newlySkippedNodeIds).toEqual([]);
  });

  it('skips downstream join and output when every incoming branch is inactive', () => {
    const result = resolveAfterNodeSuccess({
      nodes: [
        { nodeId: 'cond', status: 'SUCCEEDED' },
        { nodeId: 'a', status: 'PENDING' },
        { nodeId: 'b', status: 'PENDING' },
        { nodeId: 'join', status: 'PENDING' },
        { nodeId: 'out', status: 'PENDING' },
      ],
      edges: [
        { fromNodeId: 'cond', toNodeId: 'a', port: 'true', state: 'UNRESOLVED' },
        { fromNodeId: 'cond', toNodeId: 'b', port: 'false', state: 'UNRESOLVED' },
        { fromNodeId: 'a', toNodeId: 'join', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'b', toNodeId: 'join', port: 'default', state: 'UNRESOLVED' },
        { fromNodeId: 'join', toNodeId: 'out', port: 'default', state: 'UNRESOLVED' },
      ],
      completedNodeId: 'cond',
      activePorts: [],
      runStopActive: false,
    });

    expect(result.newlyReadyNodeIds).toEqual([]);
    expect(result.newlySkippedNodeIds).toEqual(['a', 'b', 'join', 'out']);
  });

  it('cancels newly eligible successors when runStopActive is true', () => {
    const result = resolveAfterNodeSuccess({
      nodes: [
        { nodeId: 'a', status: 'SUCCEEDED' },
        { nodeId: 'b', status: 'PENDING' },
      ],
      edges: [{ fromNodeId: 'a', toNodeId: 'b', port: 'default', state: 'UNRESOLVED' }],
      completedNodeId: 'a',
      activePorts: ['default'],
      runStopActive: true,
    });

    expect(result.newlyReadyNodeIds).toEqual([]);
    expect(result.newlyCancelledNodeIds).toEqual(['b']);
  });

  it('computes failure stop and cooperative cancellation plans', () => {
    const snapshot = [
      { nodeId: 'start', status: 'SUCCEEDED' as const },
      { nodeId: 'running_branch', status: 'RUNNING' as const },
      { nodeId: 'ready_branch', status: 'READY' as const },
      { nodeId: 'retry_branch', status: 'RETRY_WAIT' as const },
      { nodeId: 'downstream', status: 'PENDING' as const },
    ];

    expect(planFailureStop(snapshot)).toEqual(['downstream', 'ready_branch', 'retry_branch']);
    expect(planCooperativeCancellation(snapshot)).toEqual({
      nodeIdsToCancel: ['downstream', 'ready_branch', 'retry_branch'],
      hasInFlightRunningNodes: true,
    });
  });
});
