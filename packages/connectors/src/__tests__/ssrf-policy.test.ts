import { EventEmitter } from 'node:events';
import type https from 'node:https';
import { describe, expect, it } from 'vitest';
import {
  SsrfPolicyError,
  executeSsrfProtectedRequest,
  isGloballyRoutableUnicastIp,
  redactHeadersForLog,
  redactUrlForLog,
  sanitizeUserHeaders,
  validateAndResolveOutboundTarget,
} from '../http/ssrf-policy';

interface CapturedRequest {
  options: https.RequestOptions;
}

function makeMockRequestImpl(
  responder: (
    options: https.RequestOptions,
    idx: number,
  ) => { status: number; headers?: Record<string, string>; body?: string },
  captured: CapturedRequest[],
): typeof https.request {
  let idx = 0;
  return ((options: https.RequestOptions, cb?: (res: EventEmitter) => void) => {
    const currentIdx = idx++;
    captured.push({ options });
    const req = new EventEmitter() as EventEmitter & {
      write: () => void;
      end: () => void;
      destroy: () => void;
    };
    req.write = () => undefined;
    req.destroy = () => undefined;
    req.end = () => {
      const reply = responder(options, currentIdx);
      const res = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
      };
      res.statusCode = reply.status;
      res.headers = reply.headers ?? {};
      queueMicrotask(() => {
        cb?.(res);
        if (reply.body) {
          res.emit('data', Buffer.from(reply.body, 'utf8'));
        }
        res.emit('end');
      });
    };
    return req as unknown as ReturnType<typeof https.request>;
  }) as unknown as typeof https.request;
}

describe('centralized SSRF network security policy (unit)', () => {
  it('permits only globally routable unicast IPv4/IPv6 addresses', () => {
    expect(isGloballyRoutableUnicastIp('93.184.216.34')).toBe(true);
    expect(isGloballyRoutableUnicastIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);

    const blocked = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254', // AWS/GCP/Azure metadata
      '100.64.0.1', // CGNAT
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.5',
      'not-an-ip',
    ];
    for (const ip of blocked) {
      expect(isGloballyRoutableUnicastIp(ip), `Expected blocked IP: ${ip}`).toBe(false);
    }
  });

  it('rejects non-HTTPS, disallowed ports, embedded URL credentials, unallowlisted hosts, and unsafe DNS answers', async () => {
    const basePolicy = {
      allowedHosts: ['api.approved.example'],
      allowedPorts: [443],
      dnsResolver: async () => [{ address: '93.184.216.34', family: 4 as const }],
    };

    await expect(
      validateAndResolveOutboundTarget('http://api.approved.example/data', basePolicy),
    ).rejects.toMatchObject({ code: 'PROTOCOL_FORBIDDEN' });

    await expect(
      validateAndResolveOutboundTarget('https://api.approved.example:8443/data', basePolicy),
    ).rejects.toMatchObject({ code: 'PORT_FORBIDDEN' });

    await expect(
      validateAndResolveOutboundTarget('https://user:pass@api.approved.example/data', basePolicy),
    ).rejects.toMatchObject({ code: 'CREDENTIALS_IN_URL' });

    await expect(
      validateAndResolveOutboundTarget('https://evil.example/data', basePolicy),
    ).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });

    // Multi-answer DNS where one answer is private/metadata MUST be rejected.
    await expect(
      validateAndResolveOutboundTarget('https://api.approved.example/data', {
        ...basePolicy,
        dnsResolver: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_IP_ADDRESS' });

    // Valid target pins exact approved IP once.
    const approved = await validateAndResolveOutboundTarget(
      'https://api.approved.example/v1/status',
      basePolicy,
    );
    expect(approved.pinnedAddress).toBe('93.184.216.34');
    expect(approved.port).toBe(443);
  });

  it('rejects forbidden headers, oversized request bodies, and redacts sensitive values', async () => {
    expect(() => sanitizeUserHeaders({ Authorization: 'Bearer x' })).toThrow(SsrfPolicyError);
    expect(() => sanitizeUserHeaders({ Host: 'evil.com' })).toThrow(SsrfPolicyError);
    expect(() => sanitizeUserHeaders({ 'X-Safe': 'a\nb' })).toThrow(SsrfPolicyError);
    expect(sanitizeUserHeaders({ 'X-Trace': 'ok' })).toEqual({ 'x-trace': 'ok' });

    await expect(
      executeSsrfProtectedRequest({
        method: 'POST',
        url: 'https://api.approved.example/upload',
        body: 'x'.repeat(200),
        policy: {
          allowedHosts: ['api.approved.example'],
          maxRequestBytes: 50,
        },
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_TOO_LARGE' });

    expect(redactUrlForLog('https://api.approved.example/hook?token=abc&ok=1')).toBe(
      'https://api.approved.example/hook?token=%5BREDACTED%5D&ok=1',
    );
    expect(
      redactHeadersForLog({ Authorization: 'Bearer secret', Accept: 'application/json' }),
    ).toEqual({
      Authorization: '[REDACTED]',
      Accept: 'application/json',
    });
  });

  it('pins resolved IP with TLS SNI, disables agent/proxy reuse, blocks unsafe redirects, and strips cross-origin auth headers', async () => {
    let dnsCalls = 0;
    const captured: CapturedRequest[] = [];

    // DNS rebinding simulation: first lookup returns public IP, second would return loopback.
    const res = await executeSsrfProtectedRequest({
      method: 'GET',
      url: 'https://origin-a.example/v1/resource',
      headers: { Accept: 'application/json' },
      authHeaders: { Authorization: 'Bearer super-secret', 'X-API-Key': 'api-key-secret' },
      policy: {
        allowedHosts: ['origin-a.example'],
        allowedPorts: [443],
        allowRedirects: false,
        dnsResolver: async () => {
          dnsCalls += 1;
          return dnsCalls === 1
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '127.0.0.1', family: 4 }];
        },
      },
      requestImpl: makeMockRequestImpl(
        () => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: '{"ok":true}',
        }),
        captured,
      ),
    });

    expect(res.status).toBe(200);
    expect(dnsCalls).toBe(1);
    expect(captured).toHaveLength(1);
    const firstOpts = captured[0]!.options;
    expect(firstOpts.hostname).toBe('93.184.216.34');
    expect(firstOpts.servername).toBe('origin-a.example');
    expect((firstOpts.headers as Record<string, string>).Host).toBe('origin-a.example');
    expect(firstOpts.agent).toBe(false);
    expect(firstOpts.rejectUnauthorized).not.toBe(false);

    // 302 redirect rejected when allowRedirects is false.
    const redirBlocked: CapturedRequest[] = [];
    await expect(
      executeSsrfProtectedRequest({
        method: 'GET',
        url: 'https://origin-a.example/start',
        policy: {
          allowedHosts: ['origin-a.example', 'origin-b.example'],
          allowRedirects: false,
          dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
        },
        requestImpl: makeMockRequestImpl(
          () => ({ status: 302, headers: { location: 'https://origin-b.example/next' } }),
          redirBlocked,
        ),
      }),
    ).rejects.toMatchObject({ code: 'REDIRECT_FORBIDDEN' });

    // 302 redirect to metadata IP rejected even when allowRedirects is true.
    const metaBlocked: CapturedRequest[] = [];
    await expect(
      executeSsrfProtectedRequest({
        method: 'GET',
        url: 'https://origin-a.example/start',
        policy: {
          allowedHosts: ['origin-a.example', '169.254.169.254'],
          allowRedirects: true,
          dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
        },
        requestImpl: makeMockRequestImpl(
          () => ({
            status: 302,
            headers: { location: 'https://169.254.169.254/latest/meta-data' },
          }),
          metaBlocked,
        ),
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_IP_ADDRESS' });

    // Cross-origin 302 redirect strips Authorization and X-API-Key headers while preserving Accept.
    const crossOrigin: CapturedRequest[] = [];
    const redirRes = await executeSsrfProtectedRequest({
      method: 'GET',
      url: 'https://origin-a.example/start',
      headers: { Accept: 'application/json' },
      authHeaders: { Authorization: 'Bearer super-secret', 'X-API-Key': 'api-key-secret' },
      policy: {
        allowedHosts: ['origin-a.example', 'origin-b.example'],
        allowRedirects: true,
        dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
      },
      requestImpl: makeMockRequestImpl(
        (_opts, idx) =>
          idx === 0
            ? { status: 302, headers: { location: 'https://origin-b.example/final' } }
            : { status: 200, body: 'done' },
        crossOrigin,
      ),
    });

    expect(redirRes.status).toBe(200);
    expect(redirRes.redirectCount).toBe(1);
    expect(crossOrigin).toHaveLength(2);
    const hop1Headers = crossOrigin[0]!.options.headers as Record<string, string>;
    const hop2Headers = crossOrigin[1]!.options.headers as Record<string, string>;
    expect(hop1Headers.Authorization).toBe('Bearer super-secret');
    expect(hop1Headers['X-API-Key']).toBe('api-key-secret');
    expect(hop2Headers.Authorization).toBeUndefined();
    expect(hop2Headers['X-API-Key']).toBeUndefined();
    expect(hop2Headers.Accept).toBe('application/json');
  });
});
