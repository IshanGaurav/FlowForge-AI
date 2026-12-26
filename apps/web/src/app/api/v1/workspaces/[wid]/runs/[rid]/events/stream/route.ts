import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Unbuffered same-origin SSE proxy forwarding session cookies and `Last-Event-ID`
 * to the NestJS API without accepting tokens in query parameters or caching frames.
 * Explicitly propagates both client `request.signal` abort and downstream
 * `ReadableStream.cancel()` to the upstream fetch signal and body reader.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ wid: string; rid: string }> },
): Promise<Response> {
  const { wid, rid } = await context.params;
  const internalApiBase = (process.env.API_INTERNAL_BASE_URL ?? 'http://127.0.0.1:4000').replace(
    /\/+$/,
    '',
  );

  const afterSeq = request.nextUrl.searchParams.get('afterSeq');
  const qs = afterSeq !== null ? `?afterSeq=${encodeURIComponent(afterSeq)}` : '';
  const targetUrl = `${internalApiBase}/api/v1/workspaces/${encodeURIComponent(wid)}/runs/${encodeURIComponent(rid)}/events/stream${qs}`;

  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
  };
  const cookie = request.headers.get('cookie');
  if (cookie) headers.Cookie = cookie;
  const lastEventId = request.headers.get('last-event-id');
  if (lastEventId) headers['Last-Event-ID'] = lastEventId;
  const requestId = request.headers.get('x-request-id');
  if (requestId) headers['X-Request-Id'] = requestId;

  const upstreamAbort = new AbortController();
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cleaned = false;

  const onAbort = () => {
    if (!upstreamAbort.signal.aborted) {
      upstreamAbort.abort();
    }
    if (activeReader) {
      void activeReader.cancel().catch(() => undefined);
    }
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    request.signal.removeEventListener('abort', onAbort);
    if (activeReader) {
      try {
        activeReader.releaseLock();
      } catch {
        // Reader may already be released or errored during abort.
      }
      activeReader = null;
    }
  };

  if (request.signal.aborted) {
    upstreamAbort.abort();
  } else {
    request.signal.addEventListener('abort', onAbort, { once: true });
  }

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal: upstreamAbort.signal,
    });
  } catch {
    cleanup();
    return new Response(
      JSON.stringify({
        error: {
          code: 'STREAM_UNAVAILABLE',
          message: 'Unable to reach FlowForge AI execution stream.',
        },
      }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const contentType = upstream.headers.get('content-type') ?? 'application/json';
  const responseHeaders = new Headers({
    'Content-Type': contentType,
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  const upstreamReqId = upstream.headers.get('x-request-id');
  if (upstreamReqId) {
    responseHeaders.set('X-Request-Id', upstreamReqId);
  }

  if (!upstream.ok || !upstream.body) {
    cleanup();
    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  const reader = upstream.body.getReader();
  activeReader = reader;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          cleanup();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch {
        cleanup();
        try {
          controller.close();
        } catch {
          // Controller may already be closed/cancelled.
        }
      }
    },
    async cancel() {
      if (!upstreamAbort.signal.aborted) {
        upstreamAbort.abort();
      }
      await reader.cancel().catch(() => undefined);
      cleanup();
    },
  });

  return new Response(stream, {
    status: upstream.status,
    headers: responseHeaders,
  });
}
