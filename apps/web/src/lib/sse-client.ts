import type { ExecutionEventItem } from '@flowforge/contracts';

export type SseConnectionStatus =
  'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'closed';

export interface RunStreamState {
  readonly runId: string;
  readonly lastSeq: number;
  readonly events: readonly ExecutionEventItem[];
  readonly seenSeqs: ReadonlySet<number>;
  readonly gapDetected: boolean;
}

export function createStreamState(
  runId: string,
  initialEvents: readonly ExecutionEventItem[] = [],
): RunStreamState {
  const seenSeqs = new Set<number>();
  const sorted = [...initialEvents].sort((a, b) => a.seq - b.seq);
  const deduped: ExecutionEventItem[] = [];
  let lastSeq = 0;

  for (const evt of sorted) {
    if (seenSeqs.has(evt.seq)) continue;
    seenSeqs.add(evt.seq);
    deduped.push(evt);
    if (evt.seq > lastSeq) lastSeq = evt.seq;
  }

  return {
    runId,
    lastSeq,
    events: deduped,
    seenSeqs,
    gapDetected: false,
  };
}

/**
 * Pure event reducer enforcing:
 * - Run-ID isolation (foreign run events ignored).
 * - Deduplication by durable sequence number.
 * - Gap detection when `seq > lastSeq + 1`.
 * - Monotonic ascending sequence ordering.
 */
export function applyStreamEvent(
  state: RunStreamState,
  eventRunId: string,
  event: ExecutionEventItem,
): RunStreamState {
  if (eventRunId !== state.runId) {
    return state;
  }
  if (!Number.isInteger(event.seq) || event.seq <= 0) {
    return state;
  }
  if (state.seenSeqs.has(event.seq)) {
    return state;
  }

  const gapDetected = state.gapDetected || event.seq > state.lastSeq + 1;
  const nextSeen = new Set(state.seenSeqs);
  nextSeen.add(event.seq);

  const nextEvents =
    event.seq > state.lastSeq
      ? [...state.events, event]
      : [...state.events, event].sort((a, b) => a.seq - b.seq);

  return {
    runId: state.runId,
    lastSeq: Math.max(state.lastSeq, event.seq),
    events: nextEvents,
    seenSeqs: nextSeen,
    gapDetected,
  };
}

export function clearStreamGapFlag(state: RunStreamState): RunStreamState {
  if (!state.gapDetected) return state;
  return { ...state, gapDetected: false };
}

export function computeReconnectBackoffMs(attempt: number, baseMs = 500, maxMs = 10_000): number {
  const safeAttempt = Math.max(0, attempt);
  return Math.min(maxMs, Math.round(baseMs * Math.pow(2, safeAttempt)));
}
