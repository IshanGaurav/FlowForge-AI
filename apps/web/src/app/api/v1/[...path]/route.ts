import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const MAX_PROXY_BODY_BYTES = 1_048_576; // 1 MiB
export const PROXY_UPSTREAM_TIMEOUT_MS = 30_000; // 30 s

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
]);

// Strip untrusted client-supplied forwarding headers so upstream never trusts spoofed IPs/hosts.
const UNTRUSTED_FORWARDING_HEADERS = new Set([
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'forwarded',
  'x-real-ip',
  'true-client-ip',
  'cf-connecting-ip',
  'x-original-url',
  'x-rewrite-url',
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
]);

const METHODS_WITH_BODY = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const METRICS_PATH_REGEX = /^\/api\/v1\/metrics(?:\/|$)/i;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

function resolveTrustedUpstreamBase(): URL | null {
  const raw = (process.env.API_INTERNAL_BASE_URL ?? 'http://127.0.0.1:4000').trim();
  if (raw.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username.length > 0 || parsed.password.length > 0) return null;
  if (parsed.search.length > 0 || parsed.hash.length > 0) return null;
  return parsed;
}

function hasUnsafeSegmentChars(value: string): boolean {
  return (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    hasControlChars(value)
  );
}

/**
 * Iteratively decodes a segment (up to 2 passes) to catch double-encoded traversal
 * (`%252e%252e`) or encoded metrics paths (`%6d%65%74%72%69%63%73`).
 */
function decodeIteratively(segment: string): string | null {
  let current = segment;
  for (let pass = 0; pass < 2; pass += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

function validateAndNormalizeSegments(
  segments: readonly string[],
): { ok: true; encodedSegments: string[] } | { ok: false; response: Response } {
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      ok: false,
      response: jsonError(400, 'INVALID_PATH', 'Invalid API path.'),
    };
  }

  const encodedSegments: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const raw = segments[i] ?? '';
    if (hasUnsafeSegmentChars(raw)) {
      return {
        ok: false,
        response: jsonError(400, 'INVALID_PATH', 'Invalid API path segment.'),
      };
    }
    const decoded = decodeIteratively(raw);
    if (decoded === null || hasUnsafeSegmentChars(decoded)) {
      return {
        ok: false,
        response: jsonError(400, 'INVALID_PATH', 'Invalid encoded API path segment.'),
      };
    }
    if (i === 0 && decoded.trim().toLowerCase() === 'metrics') {
      return {
        ok: false,
        response: jsonError(
          403,
          'METRICS_PROXY_FORBIDDEN',
          'Infrastructure metrics are not accessible via the web proxy.',
        ),
      };
    }
    encodedSegments.push(encodeURIComponent(decoded));
  }

  return { ok: true, encodedSegments };
}

function buildUpstreamHeaders(request: NextRequest): Headers {
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || UNTRUSTED_FORWARDING_HEADERS.has(lower)) {
      return;
    }
    headers.append(key, value);
  });
  return headers;
}

function buildResponseHeaders(upstream: Response): Headers {
  const headers = new Headers();
  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie' || HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) {
      return;
    }
    headers.append(key, value);
  });

  // Preserve every Set-Cookie header individually (standard Headers iteration can collapse them).
  if (typeof upstream.headers.getSetCookie === 'function') {
    for (const cookie of upstream.headers.getSetCookie()) {
      headers.append('set-cookie', cookie);
    }
  } else {
    const single = upstream.headers.get('set-cookie');
    if (single) {
      headers.append('set-cookie', single);
    }
  }

  return headers;
}

function createUpstreamAbortSignal(requestSignal: AbortSignal | undefined): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(PROXY_UPSTREAM_TIMEOUT_MS);
  if (
    requestSignal &&
    typeof AbortSignal.any === 'function' &&
    requestSignal instanceof AbortSignal
  ) {
    return AbortSignal.any([requestSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

/**
 * Runtime same-origin API proxy that reads `API_INTERNAL_BASE_URL` on each request so a single
 * production Next.js container image can route to `http://api:4000` (Docker) or
 * `http://127.0.0.1:4000` (local dev) without rebuilding.
 *
 * Enforces strict upstream origin pinning, path/traversal validation, `/metrics` denial
 * (including encoded/case variants), untrusted forwarding-header stripping, 1 MiB body limit,
 * and 30 s upstream timeout.
 *
 * More-specific App Router handlers take precedence:
 * - `/api/v1/metrics` -> always denied (`403`)
 * - `/api/v1/workspaces/[wid]/runs/[rid]/events/stream` -> unbuffered SSE proxy
 */
async function proxyToApi(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await context.params;
  const validated = validateAndNormalizeSegments(path);
  if (!validated.ok) {
    return validated.response;
  }

  const baseUrl = resolveTrustedUpstreamBase();
  if (!baseUrl) {
    return jsonError(503, 'API_UNAVAILABLE', 'Unable to reach FlowForge AI API.');
  }

  const basePathPrefix = baseUrl.pathname.replace(/\/+$/, '');
  const search = request.nextUrl.search ?? '';
  let targetUrl: URL;
  try {
    targetUrl = new URL(
      `${basePathPrefix}/api/v1/${validated.encodedSegments.join('/')}${search}`,
      baseUrl.origin,
    );
  } catch {
    return jsonError(400, 'INVALID_PATH', 'Invalid API path.');
  }

  if (targetUrl.origin !== baseUrl.origin) {
    return jsonError(400, 'INVALID_PATH', 'Upstream destination mismatch rejected.');
  }
  if (!targetUrl.pathname.startsWith(`${basePathPrefix}/api/v1/`)) {
    return jsonError(400, 'INVALID_PATH', 'Invalid API path prefix.');
  }
  const relativeV1Path = targetUrl.pathname.slice(basePathPrefix.length);
  if (METRICS_PATH_REGEX.test(relativeV1Path)) {
    return jsonError(
      403,
      'METRICS_PROXY_FORBIDDEN',
      'Infrastructure metrics are not accessible via the web proxy.',
    );
  }

  const method = request.method.toUpperCase();
  let body: ArrayBuffer | undefined;
  if (METHODS_WITH_BODY.has(method)) {
    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_BODY_BYTES) {
        return jsonError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the 1 MiB proxy limit.');
      }
    }
    // Forward raw bytes unchanged so HMAC webhook signature checks verify the exact original body.
    const raw = await request.arrayBuffer();
    if (raw.byteLength > MAX_PROXY_BODY_BYTES) {
      return jsonError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the 1 MiB proxy limit.');
    }
    if (raw.byteLength > 0) {
      body = raw;
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl.toString(), {
      method,
      headers: buildUpstreamHeaders(request),
      body,
      redirect: 'manual',
      cache: 'no-store',
      signal: createUpstreamAbortSignal(request.signal),
    });
  } catch (error) {
    const isTimeout =
      error instanceof Error &&
      (error.name === 'TimeoutError' ||
        error.message.toLowerCase().includes('timed out') ||
        error.message.toLowerCase().includes('timeout'));
    if (isTimeout) {
      return jsonError(504, 'API_TIMEOUT', 'FlowForge AI API request timed out.');
    }
    return jsonError(503, 'API_UNAVAILABLE', 'Unable to reach FlowForge AI API.');
  }

  const responseHeaders = buildResponseHeaders(upstream);
  const responseBody =
    method === 'HEAD' || upstream.status === 204 || upstream.status === 304 ? null : upstream.body;

  return new Response(responseBody, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyToApi(request, context);
}

export async function HEAD(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyToApi(request, context);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyToApi(request, context);
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyToApi(request, context);
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyToApi(request, context);
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyToApi(request, context);
}

export async function OPTIONS(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyToApi(request, context);
}
