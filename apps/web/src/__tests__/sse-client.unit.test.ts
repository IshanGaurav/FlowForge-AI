import { describe, expect, it } from 'vitest';
import type { ExecutionEventItem } from '@flowforge/contracts';
import {
  applyStreamEvent,
  clearStreamGapFlag,
  computeReconnectBackoffMs,
  createStreamState,
} from '../lib/sse-client';

function makeEvent(seq: number, type = 'node.succeeded'): ExecutionEventItem {
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    seq,
    type,
    payload: { seq },
    createdAt: '2026-12-26T00:00:00.000Z',
  };
}

describe('sse-client state reducer (unit)', () => {
  it('deduplicates events, advances cursor monotonically, and ignores foreign run events', () => {
    let state = createStreamState('run-1', [makeEvent(1, 'run.created')]);
    expect(state.lastSeq).toBe(1);

    // Duplicate seq=1 ignored.
    state = applyStreamEvent(state, 'run-1', makeEvent(1, 'run.created'));
    expect(state.events).toHaveLength(1);

    // Foreign run event ignored.
    state = applyStreamEvent(state, 'run-2', makeEvent(2, 'node.ready'));
    expect(state.events).toHaveLength(1);
    expect(state.lastSeq).toBe(1);

    // Sequential seq=2 applied cleanly with no gap.
    state = applyStreamEvent(state, 'run-1', makeEvent(2, 'node.ready'));
    expect(state.lastSeq).toBe(2);
    expect(state.gapDetected).toBe(false);
    expect(state.events).toHaveLength(2);
  });

  it('detects sequence gaps and clears gap flag after catch-up', () => {
    let state = createStreamState('run-1', [makeEvent(1)]);
    state = applyStreamEvent(state, 'run-1', makeEvent(4));
    expect(state.gapDetected).toBe(true);
    expect(state.lastSeq).toBe(4);

    // Out-of-order fill keeps list sorted by ascending seq.
    state = applyStreamEvent(state, 'run-1', makeEvent(2));
    state = applyStreamEvent(state, 'run-1', makeEvent(3));
    expect(state.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);

    state = clearStreamGapFlag(state);
    expect(state.gapDetected).toBe(false);
  });

  it('bounds exponential reconnection backoff', () => {
    expect(computeReconnectBackoffMs(0, 500, 10_000)).toBe(500);
    expect(computeReconnectBackoffMs(1, 500, 10_000)).toBe(1000);
    expect(computeReconnectBackoffMs(2, 500, 10_000)).toBe(2000);
    expect(computeReconnectBackoffMs(10, 500, 10_000)).toBe(10_000);
  });
});
