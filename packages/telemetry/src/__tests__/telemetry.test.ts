import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  FlowForgeMetrics,
  InMemorySpanExporter,
  SpanStatusCode,
  authorizeMetricsScrapeRequest,
  createLogger,
  createSpanLinkFromTraceparent,
  getActiveTraceContext,
  initTelemetry,
  isLoopbackOrPrivateScrapeAddress,
  isPrivateScrapeAddress,
  isStrictLoopbackAddress,
  normalizeRouteGroup,
  parseValidTraceparent,
  sanitizeErrorMessage,
  sanitizeLogValue,
  sanitizeSpanAttributes,
  verifyMetricsBearerToken,
  withSpan,
} from '../index';

function captureLogs() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { stream, lines };
}

describe('Phase 9 Telemetry: Redaction, OpenTelemetry Tracing & Prometheus Metrics', () => {
  it('redacts synthetic secret canaries across nested objects, arrays, Errors, URLs, and headers', () => {
    const canaryPass = 'CANARY_PASS_998877';
    const canaryBearer = 'CANARY_BEARER_TOKEN_11223344556677';
    const canaryDbUrl = `postgresql://user:${canaryPass}@db.local:5432/flowforge`;
    const fakeProviderKey = 'AI' + 'zaSySyntheticCanaryKeyValue1234567';

    const { stream, lines } = captureLogs();
    const logger = createLogger({ service: 'test-svc', level: 'info', destination: stream });

    const nestedErr = new Error(`DB failed: ${canaryDbUrl} Authorization: Bearer ${canaryBearer}`);
    (nestedErr as unknown as Record<string, unknown>).code = 'ECONNREFUSED';

    logger.error(
      {
        event: 'op_failed',
        requestId: 'req-123',
        runId: 'run-456',
        nested: {
          password: canaryPass,
          headers: {
            authorization: `Bearer ${canaryBearer}`,
            cookie: 'ff_session=CANARY_COOKIE_VALUE',
            'x-safe-header': 'keep-me',
          },
          arr: [{ apiKey: fakeProviderKey }, `inline token=${canaryBearer}`],
        },
        err: nestedErr,
      },
      'Failure diagnostic',
    );

    const joined = lines.join('');
    expect(joined).not.toContain(canaryPass);
    expect(joined).not.toContain(canaryBearer);
    expect(joined).not.toContain('CANARY_COOKIE_VALUE');
    expect(joined).not.toContain(fakeProviderKey);
    // Operational metadata MUST remain preserved
    expect(joined).toContain('req-123');
    expect(joined).toContain('run-456');
    expect(joined).toContain('op_failed');
    expect(joined).toContain('ECONNREFUSED');
    expect(joined).toContain('keep-me');

    const sanitized = sanitizeLogValue({
      ok: 'hello',
      secretField: { deep: canaryPass },
      binary: Buffer.from(canaryPass),
    }) as Record<string, unknown>;
    expect(sanitized.secretField).toBe('[REDACTED]');
    expect(sanitized.binary).toBe('[REDACTED_BINARY]');
    expect(sanitized.ok).toBe('hello');
  });

  it('validates W3C traceparent strictly and rejects malformed or all-zero IDs', () => {
    const valid = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const parsed = parseValidTraceparent(valid);
    expect(parsed).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: 1,
      raw: valid,
    });

    expect(parseValidTraceparent('invalid-header')).toBeNull();
    expect(
      parseValidTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'),
    ).toBeNull();
    expect(
      parseValidTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'),
    ).toBeNull();
    expect(
      parseValidTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'),
    ).toBeNull();
    expect(createSpanLinkFromTraceparent(valid)?.context.traceId).toBe(
      '4bf92f3577b34da6a3ce929d0e0e4736',
    );
  });

  it('sanitizes span attributes, records spans with error status, and isolates exporter failures', async () => {
    const attrs = sanitizeSpanAttributes({
      'flowforge.node_type': 'transform',
      authorization: 'Bearer SHOULD_NOT_EXPORT',
      prompt: 'safe-check',
      'http.detail': 'postgres://u:secretpass@host:5432/db',
    });
    expect(attrs['flowforge.node_type']).toBe('transform');
    expect(attrs.authorization).toBeUndefined();
    expect(String(attrs['http.detail'])).not.toContain('secretpass');

    const exporter = new InMemorySpanExporter();
    const handle = initTelemetry({
      serviceName: 'flowforge-unit-test',
      enabled: true,
      customExporter: exporter,
      useSimpleProcessor: true,
    });
    expect(handle.enabled).toBe(true);

    let capturedTraceId = '';
    const result = await withSpan(
      'test.parent',
      { attributes: { 'flowforge.test': true, cookie: 'CANARY_SPAN_COOKIE' } },
      async () => {
        capturedTraceId = getActiveTraceContext()?.traceId ?? '';
        return 'ok';
      },
    );
    expect(result).toBe('ok');
    expect(capturedTraceId).toMatch(/^[0-9a-f]{32}$/);

    await expect(
      withSpan('test.failing', {}, async () => {
        throw new Error('boom secret=CANARY_ERR_SECRET');
      }),
    ).rejects.toThrow('boom');

    const spans = exporter.getFinishedSpans();
    expect(spans.length).toBeGreaterThanOrEqual(2);
    const failSpan = spans.find((s) => s.name === 'test.failing')!;
    expect(failSpan.status.code).toBe(SpanStatusCode.ERROR);
    expect(JSON.stringify(failSpan.attributes)).not.toContain('CANARY_SPAN_COOKIE');
    expect(failSpan.status.message).not.toContain('CANARY_ERR_SECRET');
    await handle.shutdown();

    // Fault-isolating exporter: throwing exporter must NEVER break execution
    const failingExporter = {
      export() {
        throw new Error('collector down');
      },
      shutdown: async () => {
        throw new Error('shutdown down');
      },
    };
    const faultHandle = initTelemetry({
      serviceName: 'flowforge-fault-test',
      enabled: true,
      customExporter: failingExporter,
      useSimpleProcessor: true,
    });
    const safeOut = await withSpan('test.isolated', {}, async () => 42);
    expect(safeOut).toBe(42);
    await expect(faultHandle.shutdown()).resolves.toBeUndefined();
  });

  it('bounds Prometheus route labels, enforces scrape token & IP checks, and renders valid output', async () => {
    expect(
      normalizeRouteGroup(
        '/api/v1/workspaces/11111111-1111-4111-8111-111111111111/runs/22222?foo=bar',
      ),
    ).toBe('/executions');
    expect(
      normalizeRouteGroup(
        '/api/v1/workspaces/11111111-1111-4111-8111-111111111111/observability/summary',
      ),
    ).toBe('/observability');
    expect(normalizeRouteGroup('/api/v1/webhooks/github/cred-uuid-123')).toBe('/webhooks');
    expect(normalizeRouteGroup('/api/v1/unknown/path')).toBe('/other');

    expect(isLoopbackOrPrivateScrapeAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackOrPrivateScrapeAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackOrPrivateScrapeAddress('172.18.0.5')).toBe(true);
    expect(isLoopbackOrPrivateScrapeAddress('203.0.113.10')).toBe(false);

    expect(verifyMetricsBearerToken(undefined, 'top-secret')).toBe(false);
    expect(verifyMetricsBearerToken('Bearer wrong', 'top-secret')).toBe(false);
    expect(verifyMetricsBearerToken('Bearer top-secret', 'top-secret')).toBe(true);

    const metrics = new FlowForgeMetrics({ service: 'test-api', collectDefaults: false });
    metrics.httpRequestsTotal.labels('GET', '/executions', '2xx').inc(3);
    metrics.updateDurableGauges({
      outboxPending: 7,
      outboxFailed: 1,
      nodeRunsByStatus: { READY: 2 },
      approvalsByStatus: { PENDING: 1 },
      effectsUnresolved: 1,
      effectsByStatus: { NEEDS_REVIEW: 1 },
    });
    const text = await metrics.renderPrometheus();
    expect(text).toContain('flowforge_http_requests_total');
    expect(text).toContain('route_group="/executions"');
    expect(text).toContain('flowforge_db_outbox_pending{service="test-api"} 7');
    expect(text).toContain('flowforge_db_effects_unresolved{service="test-api"} 1');
    // Unbounded labels must NEVER appear in metric definitions
    expect(text).not.toContain('run_id=');
    expect(text).not.toContain('workspace_id=');
    expect(text).not.toContain('user_id=');
  });

  it('enforces authorizeMetricsScrapeRequest against forwarding, browser, Host, non-loopback, and token abuse', () => {
    expect(isStrictLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isStrictLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isStrictLoopbackAddress('172.18.0.5')).toBe(false);
    expect(isPrivateScrapeAddress('172.18.0.5')).toBe(true);

    // Safe local loopback-only dev mode (no token, loopback bind, loopback remote, clean headers)
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: '127.0.0.1:4000' },
        remoteAddress: '127.0.0.1',
        expectedToken: '',
        bindHost: '127.0.0.1',
        nodeEnv: 'development',
      }),
    ).toEqual({ allowed: true });

    // Spoofed forwarding/browser/Host headers -> 403
    for (const hdr of [
      { 'x-forwarded-for': '127.0.0.1' },
      { forwarded: 'for=127.0.0.1' },
      { 'x-real-ip': '127.0.0.1' },
      { 'x-forwarded-host': 'localhost:4000' },
      { 'sec-fetch-site': 'same-origin' },
      { referer: 'http://localhost:3000/' },
      { origin: 'http://localhost:3000' },
      { cookie: 'ff_session=abc' },
      { host: 'evil.example.com' },
    ] as const) {
      expect(
        authorizeMetricsScrapeRequest({
          headers: hdr,
          remoteAddress: '127.0.0.1',
          expectedToken: '',
          bindHost: '127.0.0.1',
          nodeEnv: 'development',
        }),
      ).toMatchObject({ allowed: false, status: 403 });
    }

    // Non-loopback remote or 0.0.0.0 bind or production without token -> fail closed 403
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: 'host.docker.internal:4000' },
        remoteAddress: '172.18.0.5',
        expectedToken: '',
        bindHost: '0.0.0.0',
        nodeEnv: 'development',
      }),
    ).toMatchObject({ allowed: false, status: 403 });
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: '127.0.0.1:4000' },
        remoteAddress: '127.0.0.1',
        expectedToken: '',
        bindHost: '127.0.0.1',
        nodeEnv: 'production',
      }),
    ).toMatchObject({ allowed: false, status: 403 });

    // Non-loopback with token configured: invalid -> 401, valid -> allowed
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: 'host.docker.internal:4000', authorization: 'Bearer bad' },
        remoteAddress: '172.18.0.5',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
      }),
    ).toMatchObject({ allowed: false, status: 401 });
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: 'host.docker.internal:4000', authorization: 'Bearer valid-scrape-token' },
        remoteAddress: '172.18.0.5',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
      }),
    ).toEqual({ allowed: true });

    // Docker service hostnames (e.g. api:4000) are rejected by default,
    // allowed ONLY when explicitly allowlisted AND authenticated with valid Bearer token.
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: 'api:4000', authorization: 'Bearer valid-scrape-token' },
        remoteAddress: '172.18.0.5',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
      }),
    ).toMatchObject({ allowed: false, status: 403 });
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: 'api:4000' },
        remoteAddress: '172.18.0.5',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        additionalTrustedHosts: ['api', 'worker', 'scheduler'],
      }),
    ).toMatchObject({ allowed: false, status: 401 });
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: 'api:4000', authorization: 'Bearer valid-scrape-token' },
        remoteAddress: '172.18.0.5',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        additionalTrustedHosts: ['api', 'worker', 'scheduler'],
      }),
    ).toEqual({ allowed: true });
    // Invalid wildcard/malformed additional hostnames must be ignored.
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: 'evil.example.com:4000', authorization: 'Bearer valid-scrape-token' },
        remoteAddress: '172.18.0.5',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        additionalTrustedHosts: ['*.example.com', 'bad host'],
      }),
    ).toMatchObject({ allowed: false, status: 403 });

    // Multi-replica dns_sd_configs self-IP Host validation:
    // Rejected by default; allowed ONLY when allowSelfIpHost=true AND Host matches localAddress
    // AND localAddress is RFC1918 AND valid Bearer token is presented AND zero forbidden headers.
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: '172.19.0.7:9464', authorization: 'Bearer valid-scrape-token' },
        remoteAddress: '172.19.0.3',
        localAddress: '::ffff:172.19.0.7',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        allowSelfIpHost: false,
      }),
    ).toMatchObject({ allowed: false, status: 403 });
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: '172.19.0.7:9464', authorization: 'Bearer valid-scrape-token' },
        remoteAddress: '172.19.0.3',
        localAddress: '::ffff:172.19.0.7',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        allowSelfIpHost: true,
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: '172.19.0.99:9464', authorization: 'Bearer valid-scrape-token' },
        remoteAddress: '172.19.0.3',
        localAddress: '::ffff:172.19.0.7',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        allowSelfIpHost: true,
      }),
    ).toMatchObject({ allowed: false, status: 403 });
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: '203.0.113.10:9464', authorization: 'Bearer valid-scrape-token' },
        remoteAddress: '172.19.0.3',
        localAddress: '203.0.113.10',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        allowSelfIpHost: true,
      }),
    ).toMatchObject({ allowed: false, status: 403 });
    expect(
      authorizeMetricsScrapeRequest({
        headers: { host: '172.19.0.7:9464' },
        remoteAddress: '172.19.0.3',
        localAddress: '::ffff:172.19.0.7',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        allowSelfIpHost: true,
      }),
    ).toMatchObject({ allowed: false, status: 401 });
    expect(
      authorizeMetricsScrapeRequest({
        headers: {
          host: '172.19.0.7:9464',
          authorization: 'Bearer valid-scrape-token',
          'x-forwarded-for': '127.0.0.1',
        },
        remoteAddress: '172.19.0.3',
        localAddress: '::ffff:172.19.0.7',
        expectedToken: 'valid-scrape-token',
        bindHost: '0.0.0.0',
        nodeEnv: 'production',
        allowSelfIpHost: true,
      }),
    ).toMatchObject({ allowed: false, status: 403 });
  });

  it('redacts AI provider and connector error canaries across URLs, query params, and nested errors, and creates valid retry Span Links', () => {
    const authCanary = 'sk_' + 'synth_canary_value_1234567890';
    const urlCanary = `https://api.example.test/v1?api_key=${authCanary}&ok=1`;
    const aiErr = new Error(`AI provider failed calling ${urlCanary} with Bearer ${authCanary}`);
    const connectorErr = {
      message: `Connector HTTP 500 Authorization: Bearer ${authCanary}`,
      nested: [{ url: urlCanary, err: aiErr }],
    };

    const sanitizedMsg = sanitizeErrorMessage(aiErr);
    expect(sanitizedMsg).not.toContain(authCanary);
    const sanitizedObj = JSON.stringify(sanitizeLogValue(connectorErr));
    expect(sanitizedObj).not.toContain(authCanary);

    const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const link = createSpanLinkFromTraceparent(tp);
    expect(link).not.toBeNull();
    expect(link!.context.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(createSpanLinkFromTraceparent('invalid-traceparent')).toBeNull();
  });
});
