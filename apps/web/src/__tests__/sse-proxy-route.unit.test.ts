import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { GET } from '../app/api/v1/workspaces/[wid]/runs/[rid]/events/stream/route';

function makeRequest(url: string, headers: Record<string, string>, signal: AbortSignal) {
  return {
    nextUrl: new URL(url),
    headers: new Headers(headers),
    signal,
  } as unknown as NextRequest;
}

describe('Next.js SSE proxy route handler (unit)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards Cookie, Last-Event-ID, X-Request-Id, and afterSeq with unbuffered SSE headers', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('id: 3\nevent: execution_event\ndata: {}\n\n'));
        controller.close();
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'X-Request-Id': 'req-123',
        },
      });
    });

    const controller = new AbortController();
    const res = await GET(
      makeRequest(
        'http://localhost:3000/api/v1/workspaces/ws-1/runs/run-1/events/stream?afterSeq=2',
        {
          cookie: 'ff_session=opaque-cookie',
          'last-event-id': '5',
          'x-request-id': 'req-123',
        },
        controller.signal,
      ),
      { params: Promise.resolve({ wid: 'ws-1', rid: 'run-1' }) },
    );

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe(
      'http://127.0.0.1:4000/api/v1/workspaces/ws-1/runs/run-1/events/stream?afterSeq=2',
    );
    expect(capturedHeaders.Cookie).toBe('ff_session=opaque-cookie');
    expect(capturedHeaders['Last-Event-ID']).toBe('5');
    expect(capturedHeaders['X-Request-Id']).toBe('req-123');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('x-request-id')).toBe('req-123');

    const text = await res.text();
    expect(text).toContain('id: 3');
  });

  it('propagates request.signal abort to upstream signal and cancels the upstream reader', async () => {
    let upstreamSignal: AbortSignal | undefined;
    let readerCancelled = false;

    const upstreamBody = new ReadableStream<Uint8Array>({
      cancel() {
        readerCancelled = true;
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      upstreamSignal = init?.signal as AbortSignal | undefined;
      return new Response(upstreamBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const reqAbort = new AbortController();
    const res = await GET(
      makeRequest(
        'http://localhost:3000/api/v1/workspaces/ws-1/runs/run-1/events/stream',
        { cookie: 'ff_session=abc' },
        reqAbort.signal,
      ),
      { params: Promise.resolve({ wid: 'ws-1', rid: 'run-1' }) },
    );

    expect(res.status).toBe(200);
    expect(upstreamSignal?.aborted).toBe(false);

    reqAbort.abort();
    await Promise.resolve();

    expect(upstreamSignal?.aborted).toBe(true);
    expect(readerCancelled).toBe(true);
  });

  it('propagates downstream response.body.cancel() to upstream signal and reader without leaking listeners', async () => {
    let upstreamSignal: AbortSignal | undefined;
    let readerCancelled = false;

    const upstreamBody = new ReadableStream<Uint8Array>({
      cancel() {
        readerCancelled = true;
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      upstreamSignal = init?.signal as AbortSignal | undefined;
      return new Response(upstreamBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const reqAbort = new AbortController();
    const removeSpy = vi.spyOn(reqAbort.signal, 'removeEventListener');

    const res = await GET(
      makeRequest(
        'http://localhost:3000/api/v1/workspaces/ws-1/runs/run-1/events/stream',
        { cookie: 'ff_session=abc' },
        reqAbort.signal,
      ),
      { params: Promise.resolve({ wid: 'ws-1', rid: 'run-1' }) },
    );

    await res.body!.cancel();

    expect(upstreamSignal?.aborted).toBe(true);
    expect(readerCancelled).toBe(true);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('returns sanitized 503 STREAM_UNAVAILABLE when upstream fetch fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED secret details'));

    const reqAbort = new AbortController();
    const res = await GET(
      makeRequest(
        'http://localhost:3000/api/v1/workspaces/ws-1/runs/run-1/events/stream',
        {},
        reqAbort.signal,
      ),
      { params: Promise.resolve({ wid: 'ws-1', rid: 'run-1' }) },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('STREAM_UNAVAILABLE');
    expect(json.error.message).not.toContain('secret');
  });
});
