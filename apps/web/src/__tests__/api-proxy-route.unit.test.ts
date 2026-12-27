import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { GET, MAX_PROXY_BODY_BYTES, POST } from '../app/api/v1/[...path]/route';

function makeRequest(options: {
  url: string;
  method: string;
  headers?: Record<string, string>;
  bodyText?: string;
  bodyBytes?: Uint8Array;
}): NextRequest {
  const bytes =
    options.bodyBytes ??
    (options.bodyText !== undefined ? new TextEncoder().encode(options.bodyText) : null);
  return {
    method: options.method,
    nextUrl: new URL(options.url),
    headers: new Headers(options.headers ?? {}),
    signal: new AbortController().signal,
    arrayBuffer: async () =>
      bytes
        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        : new ArrayBuffer(0),
  } as unknown as NextRequest;
}

describe('Next.js runtime API proxy catch-all route (unit)', () => {
  const originalApiBase = process.env.API_INTERNAL_BASE_URL;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalApiBase === undefined) {
      delete process.env.API_INTERNAL_BASE_URL;
    } else {
      process.env.API_INTERNAL_BASE_URL = originalApiBase;
    }
  });

  it('reads API_INTERNAL_BASE_URL dynamically at runtime and preserves query strings', async () => {
    process.env.API_INTERNAL_BASE_URL = 'http://api:4000/';
    let capturedUrl = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const res = await GET(
      makeRequest({
        url: 'http://localhost:13000/api/v1/workspaces/ws-1/runs?limit=25&status=SUCCEEDED',
        method: 'GET',
        headers: { cookie: 'ff_session=opaque' },
      }),
      { params: Promise.resolve({ path: ['workspaces', 'ws-1', 'runs'] }) },
    );

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe(
      'http://api:4000/api/v1/workspaces/ws-1/runs?limit=25&status=SUCCEEDED',
    );
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it('preserves raw request bytes, strips hop-by-hop and untrusted forwarding headers, and forwards all Set-Cookie headers', async () => {
    process.env.API_INTERNAL_BASE_URL = 'http://api:4000';
    let capturedBodyText = '';
    let capturedRedirect: RequestRedirect | undefined;
    let capturedHeaders: Headers | undefined;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      capturedRedirect = init?.redirect;
      capturedHeaders = init?.headers as Headers;
      if (init?.body instanceof ArrayBuffer) {
        capturedBodyText = new TextDecoder().decode(init.body);
      }
      const resHeaders = new Headers({ 'Content-Type': 'application/json' });
      resHeaders.append('set-cookie', 'ff_session=abc; Path=/; HttpOnly; SameSite=Lax');
      resHeaders.append('set-cookie', 'ff_hint=1; Path=/; SameSite=Lax');
      return new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: resHeaders,
      });
    });

    const rawWebhookPayload = '{  "event": "issues", "spacing":  true }\n';
    const res = await POST(
      makeRequest({
        url: 'http://localhost:13000/api/v1/webhooks/github/conn-1',
        method: 'POST',
        headers: {
          host: 'evil.example.com',
          'x-forwarded-for': '203.0.113.9',
          'x-forwarded-host': 'evil.example.com',
          'x-forwarded-proto': 'https',
          forwarded: 'for=203.0.113.9',
          'x-real-ip': '203.0.113.9',
          'true-client-ip': '203.0.113.9',
          'cf-connecting-ip': '203.0.113.9',
          'x-original-url': '/api/v1/metrics',
          'x-rewrite-url': '/api/v1/metrics',
          origin: 'http://localhost:13000',
          'content-type': 'application/json',
          'x-hub-signature-256': 'sha256=deadbeef',
          'x-csrf-token': 'csrf-123',
        },
        bodyText: rawWebhookPayload,
      }),
      { params: Promise.resolve({ path: ['webhooks', 'github', 'conn-1'] }) },
    );

    expect(res.status).toBe(201);
    expect(capturedBodyText).toBe(rawWebhookPayload);
    expect(capturedRedirect).toBe('manual');
    expect(capturedHeaders?.get('host')).toBeNull();
    expect(capturedHeaders?.get('x-forwarded-for')).toBeNull();
    expect(capturedHeaders?.get('x-forwarded-host')).toBeNull();
    expect(capturedHeaders?.get('forwarded')).toBeNull();
    expect(capturedHeaders?.get('x-real-ip')).toBeNull();
    expect(capturedHeaders?.get('x-original-url')).toBeNull();
    expect(capturedHeaders?.get('x-rewrite-url')).toBeNull();
    expect(capturedHeaders?.get('origin')).toBe('http://localhost:13000');
    expect(capturedHeaders?.get('x-hub-signature-256')).toBe('sha256=deadbeef');
    expect(capturedHeaders?.get('x-csrf-token')).toBe('csrf-123');
    expect(res.headers.getSetCookie()).toEqual([
      'ff_session=abc; Path=/; HttpOnly; SameSite=Lax',
      'ff_hint=1; Path=/; SameSite=Lax',
    ]);
  });

  it('blocks /api/v1/metrics across raw, uppercase, subpath, and encoded variants', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const segments of [
      ['metrics'],
      ['METRICS'],
      ['metrics', 'extra'],
      ['%6d%65%74%72%69%63%73'],
      ['%256d%2565%2574%2572%2569%2563%2573'],
    ]) {
      const res = await GET(
        makeRequest({
          url: 'http://localhost:13000/api/v1/metrics',
          method: 'GET',
        }),
        { params: Promise.resolve({ path: segments }) },
      );
      expect(res.status).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects path traversal, slashes, backslashes, and malformed encodings with 400', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const segments of [
      [],
      ['..', 'secret'],
      ['.', 'health'],
      ['%2e%2e', 'metrics'],
      ['%252e%252e', 'metrics'],
      ['workspaces', 'a/b'],
      ['workspaces', 'a\\b'],
      ['workspaces', '%2fmetrics'],
      ['workspaces', '%E0%A4%A'],
    ]) {
      const res = await GET(
        makeRequest({
          url: 'http://localhost:13000/api/v1/test',
          method: 'GET',
        }),
        { params: Promise.resolve({ path: segments }) },
      );
      expect(res.status).toBe(400);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed with 503 if API_INTERNAL_BASE_URL is invalid or carries credentials/query', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const bad of [
      'ftp://api:4000',
      'http://user:pass@api:4000',
      'http://api:4000?leak=1',
      'not-a-url',
    ]) {
      process.env.API_INTERNAL_BASE_URL = bad;
      const res = await GET(
        makeRequest({ url: 'http://localhost:13000/api/v1/health/live', method: 'GET' }),
        { params: Promise.resolve({ path: ['health', 'live'] }) },
      );
      expect(res.status).toBe(503);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects request bodies exceeding 1 MiB with 413 without calling upstream', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const oversizedHeaderRes = await POST(
      makeRequest({
        url: 'http://localhost:13000/api/v1/webhooks/github/conn-1',
        method: 'POST',
        headers: { 'content-length': String(MAX_PROXY_BODY_BYTES + 1) },
        bodyText: '{}',
      }),
      { params: Promise.resolve({ path: ['webhooks', 'github', 'conn-1'] }) },
    );
    expect(oversizedHeaderRes.status).toBe(413);

    const oversizedBodyRes = await POST(
      makeRequest({
        url: 'http://localhost:13000/api/v1/webhooks/github/conn-1',
        method: 'POST',
        bodyBytes: new Uint8Array(MAX_PROXY_BODY_BYTES + 1),
      }),
      { params: Promise.resolve({ path: ['webhooks', 'github', 'conn-1'] }) },
    );
    expect(oversizedBodyRes.status).toBe(413);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns sanitized 504 on upstream timeout and 503 on upstream network failure', async () => {
    const timeoutErr = new Error('The operation was aborted due to timeout');
    timeoutErr.name = 'TimeoutError';
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(timeoutErr);
    const timeoutRes = await GET(
      makeRequest({
        url: 'http://localhost:13000/api/v1/health/ready',
        method: 'GET',
      }),
      { params: Promise.resolve({ path: ['health', 'ready'] }) },
    );
    expect(timeoutRes.status).toBe(504);
    await expect(timeoutRes.json()).resolves.toMatchObject({ error: { code: 'API_TIMEOUT' } });

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('ECONNREFUSED internal secret'));
    const errRes = await GET(
      makeRequest({
        url: 'http://localhost:13000/api/v1/health/ready',
        method: 'GET',
      }),
      { params: Promise.resolve({ path: ['health', 'ready'] }) },
    );
    expect(errRes.status).toBe(503);
    const json = (await errRes.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('API_UNAVAILABLE');
    expect(json.error.message).not.toContain('secret');
  });
});
