'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SSE_EVENT_ACCESS_REVOKED,
  SSE_EVENT_EXECUTION,
  SSE_EVENT_RUN_TERMINAL,
  SSE_EVENT_STREAM_END,
  type ExecutionEventItem,
  type WorkflowRunDetail,
  type WorkflowRunStatus,
} from '@flowforge/contracts';
import { apiRuns, ApiClientError } from '@/lib/api-client';
import {
  applyStreamEvent,
  clearStreamGapFlag,
  computeReconnectBackoffMs,
  createStreamState,
  type RunStreamState,
  type SseConnectionStatus,
} from '@/lib/sse-client';

const TERMINAL_STATUSES = new Set<WorkflowRunStatus>([
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'NEEDS_REVIEW',
]);

export interface UseRunEventStreamResult {
  readonly run: WorkflowRunDetail | null;
  readonly events: readonly ExecutionEventItem[];
  readonly lastSeq: number;
  readonly connectionStatus: SseConnectionStatus;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
}

/**
 * Reusable live execution subscription hook combining:
 * 1. Initial authoritative snapshot + cursor hydration (`apiRuns.get` + `apiRuns.events`).
 * 2. Same-origin authenticated SSE stream (`/api/v1/workspaces/:wid/runs/:rid/events/stream`).
 * 3. Deduplication by `(runId, seq)`, gap detection with JSON catch-up, and bounded reconnect.
 * 4. Automatic fallback polling while disconnected; stops polling when SSE connects or run ends.
 * 5. Complete cleanup on unmount, logout, workspace change, or run change.
 */
export function useRunEventStream(options: {
  workspaceId: string | null;
  runId: string | null;
  enabled: boolean;
  onUnauthorized?: () => void;
}): UseRunEventStreamResult {
  const { workspaceId, runId, enabled, onUnauthorized } = options;

  const [run, setRun] = useState<WorkflowRunDetail | null>(null);
  const [streamState, setStreamState] = useState<RunStreamState>(() =>
    createStreamState(runId ?? ''),
  );
  const [connectionStatus, setConnectionStatus] = useState<SseConnectionStatus>('idle');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const activeRunIdRef = useRef<string | null>(runId);
  const streamStateRef = useRef<RunStreamState>(streamState);
  const runStatusRef = useRef<WorkflowRunStatus | null>(null);
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;
  streamStateRef.current = streamState;

  const fetchSnapshot = useCallback(
    async (wsId: string, rId: string): Promise<WorkflowRunDetail | null> => {
      try {
        const [detail, evtRes] = await Promise.all([
          apiRuns.get(wsId, rId),
          apiRuns.events(wsId, rId, streamStateRef.current.lastSeq, 200),
        ]);
        if (activeRunIdRef.current !== rId) return null;

        setRun(detail);
        runStatusRef.current = detail.status;
        setError(null);

        if (evtRes.events.length > 0) {
          setStreamState((prev) => {
            if (prev.runId !== rId) return prev;
            let next = prev;
            for (const evt of evtRes.events) {
              next = applyStreamEvent(next, rId, evt);
            }
            return clearStreamGapFlag(next);
          });
        }
        return detail;
      } catch (err) {
        if (activeRunIdRef.current !== rId) return null;
        if (err instanceof ApiClientError && err.status === 401) {
          unauthorizedRef.current?.();
          return null;
        }
        setError(err instanceof ApiClientError ? err.message : 'Failed to load execution.');
        return null;
      } finally {
        if (activeRunIdRef.current === rId) {
          setLoading(false);
        }
      }
    },
    [],
  );

  const catchUpMissingEvents = useCallback(async (wsId: string, rId: string) => {
    try {
      const evtRes = await apiRuns.events(wsId, rId, 0, 200);
      if (activeRunIdRef.current !== rId) return;
      setStreamState((prev) => {
        if (prev.runId !== rId) return prev;
        let next = createStreamState(rId, prev.events);
        for (const evt of evtRes.events) {
          next = applyStreamEvent(next, rId, evt);
        }
        return clearStreamGapFlag(next);
      });
    } catch {
      // Snapshot polling / reconnect will recover on next tick.
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!workspaceId || !runId) return;
    await fetchSnapshot(workspaceId, runId);
  }, [workspaceId, runId, fetchSnapshot]);

  useEffect(() => {
    activeRunIdRef.current = runId;
    runStatusRef.current = null;
    setRun(null);
    setError(null);
    const fresh = createStreamState(runId ?? '');
    streamStateRef.current = fresh;
    setStreamState(fresh);

    if (!enabled || !workspaceId || !runId) {
      setLoading(false);
      setConnectionStatus('idle');
      return;
    }

    let disposed = false;
    let eventSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectAttempt = 0;

    const stopFallbackPolling = () => {
      if (fallbackPollTimer) {
        clearInterval(fallbackPollTimer);
        fallbackPollTimer = null;
      }
    };

    const startFallbackPolling = () => {
      if (fallbackPollTimer || disposed) return;
      fallbackPollTimer = setInterval(() => {
        if (disposed || (runStatusRef.current && TERMINAL_STATUSES.has(runStatusRef.current))) {
          stopFallbackPolling();
          return;
        }
        void fetchSnapshot(workspaceId, runId);
      }, 2000);
    };

    const closeStream = () => {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const openStream = () => {
      if (disposed) return;
      if (runStatusRef.current && TERMINAL_STATUSES.has(runStatusRef.current)) {
        setConnectionStatus('closed');
        stopFallbackPolling();
        return;
      }

      closeStream();
      setConnectionStatus(reconnectAttempt === 0 ? 'connecting' : 'reconnecting');

      const cursor = streamStateRef.current.lastSeq;
      const url = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/runs/${encodeURIComponent(runId)}/events/stream?afterSeq=${cursor}`;
      const es = new EventSource(url, { withCredentials: true });
      eventSource = es;

      es.onopen = () => {
        if (disposed || activeRunIdRef.current !== runId) {
          es.close();
          return;
        }
        reconnectAttempt = 0;
        setConnectionStatus('connected');
        stopFallbackPolling();
      };

      es.addEventListener(SSE_EVENT_EXECUTION, (msg) => {
        if (disposed || activeRunIdRef.current !== runId) return;
        try {
          const parsed = JSON.parse((msg as MessageEvent<string>).data) as ExecutionEventItem;
          setStreamState((prev) => {
            if (prev.runId !== runId) return prev;
            const next = applyStreamEvent(prev, runId, parsed);
            if (next.gapDetected) {
              void catchUpMissingEvents(workspaceId, runId);
            }
            return next;
          });
          // Refresh authoritative run detail snapshot for node outputs / statuses / durations.
          void fetchSnapshot(workspaceId, runId);
        } catch {
          // Ignore malformed frame safely.
        }
      });

      es.addEventListener(SSE_EVENT_RUN_TERMINAL, () => {
        if (disposed || activeRunIdRef.current !== runId) return;
        void fetchSnapshot(workspaceId, runId).finally(() => {
          closeStream();
          stopFallbackPolling();
          setConnectionStatus('closed');
        });
      });

      es.addEventListener(SSE_EVENT_ACCESS_REVOKED, () => {
        if (disposed || activeRunIdRef.current !== runId) return;
        closeStream();
        stopFallbackPolling();
        setConnectionStatus('disconnected');
        unauthorizedRef.current?.();
      });

      es.addEventListener(SSE_EVENT_STREAM_END, () => {
        if (disposed || activeRunIdRef.current !== runId) return;
        closeStream();
        if (runStatusRef.current && TERMINAL_STATUSES.has(runStatusRef.current)) {
          setConnectionStatus('closed');
          return;
        }
        reconnectTimer = setTimeout(openStream, 500);
      });

      es.onerror = () => {
        if (disposed || activeRunIdRef.current !== runId) return;
        es.close();
        eventSource = null;

        if (runStatusRef.current && TERMINAL_STATUSES.has(runStatusRef.current)) {
          stopFallbackPolling();
          setConnectionStatus('closed');
          return;
        }

        setConnectionStatus('reconnecting');
        startFallbackPolling();

        const delayMs = computeReconnectBackoffMs(reconnectAttempt);
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(openStream, delayMs);
      };
    };

    setLoading(true);
    void fetchSnapshot(workspaceId, runId).then((detail) => {
      if (disposed || activeRunIdRef.current !== runId) return;
      if (!detail || TERMINAL_STATUSES.has(detail.status)) {
        setConnectionStatus('closed');
        return;
      }
      openStream();
    });

    return () => {
      disposed = true;
      closeStream();
      stopFallbackPolling();
    };
  }, [enabled, workspaceId, runId, fetchSnapshot, catchUpMissingEvents]);

  return {
    run,
    events: streamState.events,
    lastSeq: streamState.lastSeq,
    connectionStatus,
    loading,
    error,
    refresh,
  };
}
