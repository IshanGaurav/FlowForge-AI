import { lookup } from 'node:dns/promises';
import https from 'node:https';
import zlib from 'node:zlib';
import ipaddr from 'ipaddr.js';

export class SsrfPolicyError extends Error {
  readonly code:
    | 'INVALID_URL'
    | 'PROTOCOL_FORBIDDEN'
    | 'CREDENTIALS_IN_URL'
    | 'PORT_FORBIDDEN'
    | 'HOST_NOT_ALLOWED'
    | 'UNSAFE_IP_ADDRESS'
    | 'DNS_RESOLUTION_FAILED'
    | 'REDIRECT_FORBIDDEN'
    | 'REDIRECT_LIMIT_EXCEEDED'
    | 'REQUEST_TOO_LARGE'
    | 'RESPONSE_TOO_LARGE'
    | 'HEADER_FORBIDDEN'
    | 'REQUEST_TIMEOUT'
    | 'REQUEST_ABORTED'
    | 'NETWORK_ERROR';

  constructor(code: SsrfPolicyError['code'], message: string) {
    super(message);
    this.name = 'SsrfPolicyError';
    this.code = code;
  }
}

export interface DnsAnswer {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsResolverFn = (hostname: string) => Promise<readonly DnsAnswer[]>;

export interface OutboundNetworkPolicy {
  readonly allowedHosts: readonly string[];
  readonly allowedPorts?: readonly number[];
  readonly allowRedirects?: boolean;
  readonly maxRedirects?: number;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly timeoutMs?: number;
  readonly dnsResolver?: DnsResolverFn;
}

export interface ApprovedTarget {
  readonly url: URL;
  readonly pinnedAddress: string;
  readonly family: 4 | 6;
  readonly port: number;
}

const DEFAULT_ALLOWED_PORTS: readonly number[] = [443];
const DEFAULT_MAX_REQUEST_BYTES = 131_072; // 128 KiB
const DEFAULT_MAX_RESPONSE_BYTES = 524_288; // 512 KiB
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 3;

const FORBIDDEN_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'transfer-encoding',
  'content-length',
  'proxy-authorization',
  'proxy-connection',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
]);

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-hub-signature-256',
  'proxy-authorization',
]);

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'api_key',
  'apikey',
  'secret',
  'password',
  'key',
  'sig',
  'signature',
]);

export function redactUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '[INVALID_URL]';
  }
}

export function redactHeadersForLog(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? '[REDACTED]' : v;
  }
  return out;
}

/**
 * Returns `true` strictly for globally routable unicast IPv4/IPv6 addresses.
 * Rejects loopback, private RFC1918, link-local (incl. 169.254.169.254 cloud metadata),
 * CGNAT, unspecified, multicast, unique-local IPv6, reserved, and IPv4-mapped unsafe addresses.
 */
export function isGloballyRoutableUnicastIp(rawIp: string): boolean {
  const clean = rawIp.trim().replace(/^\[|\]$/g, '');
  if (!ipaddr.isValid(clean)) {
    return false;
  }

  let parsed = ipaddr.parse(clean);
  if (parsed.kind() === 'ipv6') {
    const ipv6 = parsed as ipaddr.IPv6;
    if (ipv6.isIPv4MappedAddress()) {
      parsed = ipv6.toIPv4Address();
    } else {
      return ipv6.range() === 'unicast';
    }
  }

  const ipv4 = parsed as ipaddr.IPv4;
  return ipv4.range() === 'unicast';
}

function defaultDnsResolver(hostname: string): Promise<readonly DnsAnswer[]> {
  return lookup(hostname, { all: true, verbatim: true }).then((entries) =>
    entries.map((e) => ({
      address: e.address,
      family: e.family === 6 ? 6 : 4,
    })),
  );
}

function isHostAllowlisted(hostname: string, allowedHosts: readonly string[]): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((entry) => {
    const allowed = entry.toLowerCase().trim().replace(/\.$/, '');
    if (!allowed) return false;
    return normalized === allowed;
  });
}

export function sanitizeUserHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!headers) return {};
  const result: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    const key = rawKey.trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(key)) {
      throw new SsrfPolicyError('HEADER_FORBIDDEN', `Invalid HTTP header name "${rawKey}".`);
    }
    if (FORBIDDEN_REQUEST_HEADERS.has(key) || SENSITIVE_HEADERS.has(key)) {
      throw new SsrfPolicyError(
        'HEADER_FORBIDDEN',
        `Header "${rawKey}" cannot be supplied directly in workflow config.`,
      );
    }
    if (/[\r\n]/.test(value)) {
      throw new SsrfPolicyError(
        'HEADER_FORBIDDEN',
        `Header "${rawKey}" contains illegal newlines.`,
      );
    }
    result[key] = value;
  }
  return result;
}

/**
 * Validates an outbound URL against the centralized SSRF policy and resolves DNS
 * ONCE to pin the exact approved IP address, preventing DNS rebinding races.
 */
export async function validateAndResolveOutboundTarget(
  rawUrl: string,
  policy: OutboundNetworkPolicy,
): Promise<ApprovedTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfPolicyError('INVALID_URL', 'Destination URL is invalid.');
  }

  if (url.protocol !== 'https:') {
    throw new SsrfPolicyError(
      'PROTOCOL_FORBIDDEN',
      `Only https:// destinations are allowed in production policy (got "${url.protocol}").`,
    );
  }

  if (url.username || url.password) {
    throw new SsrfPolicyError(
      'CREDENTIALS_IN_URL',
      'Embedded URL credentials (user:pass@host) are forbidden.',
    );
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new SsrfPolicyError('INVALID_URL', 'URL hostname is missing.');
  }

  const port = url.port ? Number(url.port) : 443;
  const allowedPorts = policy.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  if (!Number.isInteger(port) || !allowedPorts.includes(port)) {
    throw new SsrfPolicyError(
      'PORT_FORBIDDEN',
      `Port ${port} is not in the allowed outbound port list.`,
    );
  }

  if (!isHostAllowlisted(hostname, policy.allowedHosts)) {
    throw new SsrfPolicyError(
      'HOST_NOT_ALLOWED',
      `Host "${hostname}" is not permitted by the server outbound allowlist.`,
    );
  }

  // Literal IP check (covers IPv4, IPv6, and IPv4-mapped IPv6).
  if (ipaddr.isValid(hostname)) {
    if (!isGloballyRoutableUnicastIp(hostname)) {
      throw new SsrfPolicyError(
        'UNSAFE_IP_ADDRESS',
        `Destination IP "${hostname}" is not a globally routable unicast address.`,
      );
    }
    const parsed = ipaddr.parse(hostname);
    return {
      url,
      pinnedAddress: parsed.toString(),
      family: parsed.kind() === 'ipv6' ? 6 : 4,
      port,
    };
  }

  const resolver = policy.dnsResolver ?? defaultDnsResolver;
  let answers: readonly DnsAnswer[];
  try {
    answers = await resolver(hostname);
  } catch {
    throw new SsrfPolicyError('DNS_RESOLUTION_FAILED', `DNS lookup failed for host "${hostname}".`);
  }

  if (!answers || answers.length === 0) {
    throw new SsrfPolicyError(
      'DNS_RESOLUTION_FAILED',
      `DNS lookup returned no addresses for host "${hostname}".`,
    );
  }

  // Reject if ANY resolved address is non-unicast / unsafe.
  for (const answer of answers) {
    if (!isGloballyRoutableUnicastIp(answer.address)) {
      throw new SsrfPolicyError(
        'UNSAFE_IP_ADDRESS',
        `Host "${hostname}" resolved to a prohibited non-public address.`,
      );
    }
  }

  const chosen = answers[0]!;
  return {
    url,
    pinnedAddress: chosen.address,
    family: chosen.family,
    port,
  };
}

export interface SafeHttpRequestOptions {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly authHeaders?: Readonly<Record<string, string>>;
  readonly body?: string | Buffer;
  readonly signal?: AbortSignal;
  readonly policy: OutboundNetworkPolicy;
  /**
   * Optional server/test-only transport injection to verify outbound TLS/SNI/DNS-pinning/redirect
   * behavior without weakening production IP allowlist checks. Never exposed in workflow schemas.
   */
  readonly requestImpl?: typeof https.request;
}

export interface SafeHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly finalUrl: string;
  readonly redirectCount: number;
}

function decompressBounded(
  raw: Buffer,
  contentEncoding: string | undefined,
  maxBytes: number,
): Buffer {
  const enc = (contentEncoding ?? '').toLowerCase().trim();
  if (!enc || enc === 'identity') {
    return raw;
  }
  try {
    if (enc === 'gzip') {
      return zlib.gunzipSync(raw, { maxOutputLength: maxBytes });
    }
    if (enc === 'deflate') {
      return zlib.inflateSync(raw, { maxOutputLength: maxBytes });
    }
    if (enc === 'br') {
      return zlib.brotliDecompressSync(raw, { maxOutputLength: maxBytes });
    }
    return raw;
  } catch {
    throw new SsrfPolicyError(
      'RESPONSE_TOO_LARGE',
      `Decompressed response exceeded maximum allowed limit of ${maxBytes} bytes.`,
    );
  }
}

function executeSinglePinnedHttpsRequest(
  target: ApprovedTarget,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  maxResponseBytes: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  requestImpl: typeof https.request = https.request,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SsrfPolicyError('REQUEST_ABORTED', 'Outbound request was aborted.'));
      return;
    }

    const req = requestImpl(
      {
        hostname: target.pinnedAddress,
        port: target.port,
        path: `${target.url.pathname}${target.url.search}`,
        method,
        servername: target.url.hostname, // Preserve TLS SNI & certificate hostname check
        family: target.family,
        headers: {
          ...headers,
          Host: target.url.host,
          ...(body ? { 'Content-Length': String(body.length) } : {}),
        },
        agent: false, // Never inherit global proxy agents or stale pooled sockets
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;

        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxResponseBytes) {
            req.destroy();
            reject(
              new SsrfPolicyError(
                'RESPONSE_TOO_LARGE',
                `Response exceeded maximum allowed size of ${maxResponseBytes} bytes.`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          const flatHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') flatHeaders[k.toLowerCase()] = v;
            else if (Array.isArray(v)) flatHeaders[k.toLowerCase()] = v.join(', ');
          }
          try {
            const decompressed = decompressBounded(
              Buffer.concat(chunks),
              flatHeaders['content-encoding'],
              maxResponseBytes,
            );
            resolve({
              status: res.statusCode ?? 0,
              headers: flatHeaders,
              body: decompressed,
            });
          } catch (err) {
            reject(err);
          }
        });

        res.on('error', (err) => {
          reject(new SsrfPolicyError('NETWORK_ERROR', err.message || 'Response stream failed.'));
        });
      },
    );

    const onAbort = () => {
      req.destroy();
      reject(new SsrfPolicyError('REQUEST_ABORTED', 'Outbound request was aborted.'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      req.destroy();
      reject(
        new SsrfPolicyError('REQUEST_TIMEOUT', `Outbound request timed out after ${timeoutMs}ms.`),
      );
    });

    req.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new SsrfPolicyError('NETWORK_ERROR', err.message || 'Outbound request failed.'));
    });

    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });

    if (body && body.length > 0) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Executes an HTTPS request strictly governed by `OutboundNetworkPolicy`:
 * - DNS resolved once & pinned with TLS SNI preserved.
 * - Redirects disabled by default; when enabled, each hop is fully re-validated and
 *   authorization headers are stripped when crossing origins.
 * - Bounded request, response, decompressed sizes and timeout.
 */
export async function executeSsrfProtectedRequest(
  options: SafeHttpRequestOptions,
): Promise<SafeHttpResponse> {
  const maxRequestBytes = options.policy.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const maxResponseBytes = options.policy.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const timeoutMs = options.policy.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const allowRedirects = options.policy.allowRedirects ?? false;
  const maxRedirects = options.policy.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  const bodyBuf =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, 'utf8');

  if (bodyBuf && bodyBuf.length > maxRequestBytes) {
    throw new SsrfPolicyError(
      'REQUEST_TOO_LARGE',
      `Request body (${bodyBuf.length} bytes) exceeds limit of ${maxRequestBytes} bytes.`,
    );
  }

  let currentUrl = options.url;
  let currentMethod = options.method;
  let currentOrigin: string | null = null;
  let currentHeaders: Record<string, string> = {
    ...(options.headers ?? {}),
    ...(options.authHeaders ?? {}),
  };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const target = await validateAndResolveOutboundTarget(currentUrl, options.policy);
    if (currentOrigin === null) {
      currentOrigin = target.url.origin;
    } else if (target.url.origin !== currentOrigin) {
      // Never forward authorization or API keys across different origins.
      const stripped: Record<string, string> = {};
      for (const [k, v] of Object.entries(currentHeaders)) {
        if (!SENSITIVE_HEADERS.has(k.toLowerCase())) {
          stripped[k] = v;
        }
      }
      currentHeaders = stripped;
      currentOrigin = target.url.origin;
    }

    const res = await executeSinglePinnedHttpsRequest(
      target,
      currentMethod,
      currentHeaders,
      currentMethod === 'GET' || currentMethod === 'DELETE' ? undefined : bodyBuf,
      maxResponseBytes,
      timeoutMs,
      options.signal,
      options.requestImpl,
    );

    const isRedirect =
      res.status >= 300 && res.status < 400 && typeof res.headers.location === 'string';
    if (!isRedirect) {
      return {
        status: res.status,
        headers: res.headers,
        body: res.body,
        finalUrl: target.url.toString(),
        redirectCount: hop,
      };
    }

    if (!allowRedirects) {
      throw new SsrfPolicyError(
        'REDIRECT_FORBIDDEN',
        `Redirect (HTTP ${res.status}) rejected because automatic redirects are disabled.`,
      );
    }

    if (hop >= maxRedirects) {
      throw new SsrfPolicyError(
        'REDIRECT_LIMIT_EXCEEDED',
        `Exceeded maximum redirect hops (${maxRedirects}).`,
      );
    }

    currentUrl = new URL(res.headers.location!, target.url).toString();
    if (res.status === 303) {
      currentMethod = 'GET';
    }
  }

  throw new SsrfPolicyError('REDIRECT_LIMIT_EXCEEDED', 'Exceeded maximum redirect hops.');
}
