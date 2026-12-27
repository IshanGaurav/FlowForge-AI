import { timingSafeEqual } from 'node:crypto';
import http, { type Server } from 'node:http';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Logger } from './logger';

export const BOUNDED_ROUTE_GROUPS = [
  '/auth',
  '/workspaces',
  '/workflows',
  '/executions',
  '/approvals',
  '/credentials',
  '/triggers',
  '/webhooks',
  '/ai',
  '/audit',
  '/observability',
  '/health',
  '/metrics',
  '/other',
] as const;

export type BoundedRouteGroup = (typeof BOUNDED_ROUTE_GROUPS)[number];

/**
 * Collapses arbitrary HTTP paths into a strictly bounded Prometheus label set.
 * Never includes UUIDs, run IDs, workspace IDs, user IDs, credential IDs, or query strings.
 */
export function normalizeRouteGroup(rawPath: string | undefined): BoundedRouteGroup {
  const path = (rawPath ?? '/').split('?')[0] ?? '/';
  const cleaned = path.replace(/^\/api\/v1/, '');
  if (cleaned.startsWith('/auth')) return '/auth';
  if (cleaned.startsWith('/webhooks')) return '/webhooks';
  if (cleaned.startsWith('/health')) return '/health';
  if (cleaned.startsWith('/metrics')) return '/metrics';
  if (/^\/workspaces\/[^/]+\/observability/.test(cleaned)) return '/observability';
  if (/^\/workspaces\/[^/]+\/approvals/.test(cleaned)) return '/approvals';
  if (/^\/workspaces\/[^/]+\/audit-events/.test(cleaned)) return '/audit';
  if (/^\/workspaces\/[^/]+\/credentials/.test(cleaned)) return '/credentials';
  if (/^\/workspaces\/[^/]+\/triggers/.test(cleaned)) return '/triggers';
  if (/^\/workspaces\/[^/]+\/ai/.test(cleaned)) return '/ai';
  if (/^\/workspaces\/[^/]+\/runs/.test(cleaned)) return '/executions';
  if (/^\/workspaces\/[^/]+\/workflows/.test(cleaned)) return '/workflows';
  if (cleaned.startsWith('/workspaces')) return '/workspaces';
  return '/other';
}

export function statusCodeClass(status: number): string {
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  if (status >= 300) return '3xx';
  if (status >= 200) return '2xx';
  return '1xx';
}

export interface DurableMetricsSnapshot {
  readonly outboxPending: number;
  readonly outboxFailed: number;
  readonly nodeRunsByStatus: Readonly<Record<string, number>>;
  readonly approvalsByStatus: Readonly<Record<string, number>>;
  readonly effectsUnresolved: number;
  readonly effectsByStatus: Readonly<Record<string, number>>;
}

/**
 * Shared Prometheus metrics registry with strictly bounded label cardinalities.
 *
 * Ownership semantics:
 * - Counters/Histograms are process-local monotonic observations scraped per service.
 * - Durable Gauges (`flowforge_db_*`) are refreshed from PostgreSQL on a bounded TTL
 *   and reflect authoritative cluster-wide state (never multiplied per worker).
 */
export class FlowForgeMetrics {
  readonly registry: Registry;

  // API metrics
  readonly httpRequestsTotal: Counter<'method' | 'route_group' | 'status_class'>;
  readonly httpErrorsTotal: Counter<'method' | 'route_group' | 'status_class'>;
  readonly httpRequestDurationSeconds: Histogram<'method' | 'route_group' | 'status_class'>;
  readonly httpActiveRequests: Gauge;

  // Execution engine metrics
  readonly workflowRunsStartedTotal: Counter<'trigger_type'>;
  readonly workflowRunsCompletedTotal: Counter<'status'>;
  readonly workflowRunDurationSeconds: Histogram<'status'>;
  readonly nodeExecutionsTotal: Counter<'node_type' | 'status'>;
  readonly nodeExecutionDurationSeconds: Histogram<'node_type' | 'status'>;
  readonly nodeRetriesTotal: Counter<'error_class'>;
  readonly workerActiveJobs: Gauge;
  readonly workerConcurrencyCapacity: Gauge;
  readonly outboxDispatchedTotal: Counter<'outcome'>;
  readonly outboxDispatchDelaySeconds: Histogram;
  readonly leaseRecoveriesTotal: Counter<'outcome'>;
  readonly staleFenceRejectionsTotal: Counter;
  readonly queueToExecutionLatencySeconds: Histogram;

  // Approvals & Integrations
  readonly approvalsDecidedTotal: Counter<'decision' | 'outcome'>;
  readonly approvalWaitDurationSeconds: Histogram<'decision'>;
  readonly effectsTotal: Counter<'connector_kind' | 'transport_mode' | 'status'>;
  readonly connectorDurationSeconds: Histogram<'connector_kind' | 'transport_mode' | 'status'>;
  readonly connectorErrorsTotal: Counter<'connector_kind' | 'error_class'>;
  readonly webhooksTotal: Counter<'source' | 'outcome'>;

  // AI & MCP
  readonly aiProviderRequestsTotal: Counter<'provider' | 'is_mock' | 'outcome'>;
  readonly aiProviderDurationSeconds: Histogram<'provider' | 'is_mock'>;
  readonly aiTokensTotal: Counter<'provider' | 'is_mock' | 'direction'>;
  readonly aiQuotaRejectionsTotal: Counter<'scope'>;
  readonly aiUnknownUsageSettlementsTotal: Counter<'provider' | 'is_mock'>;
  readonly agentStepsTotal: Counter<'kind' | 'status'>;
  readonly aiToolPolicyViolationsTotal: Counter;
  readonly mcpCallsTotal: Counter<'tool' | 'outcome'>;
  readonly mcpCallDurationSeconds: Histogram<'tool'>;

  // DB-derived durable gauges (authoritative cluster state)
  readonly dbOutboxPending: Gauge;
  readonly dbOutboxFailed: Gauge;
  readonly dbNodeRuns: Gauge<'status'>;
  readonly dbApprovals: Gauge<'status'>;
  readonly dbEffectsUnresolved: Gauge;
  readonly dbEffects: Gauge<'status'>;

  constructor(options: { readonly service: string; readonly collectDefaults?: boolean }) {
    this.registry = new Registry();
    this.registry.setDefaultLabels({ service: options.service });

    if (options.collectDefaults !== false) {
      collectDefaultMetrics({ register: this.registry, prefix: 'flowforge_' });
    }

    this.httpRequestsTotal = new Counter({
      name: 'flowforge_http_requests_total',
      help: 'Total HTTP requests processed by the API.',
      labelNames: ['method', 'route_group', 'status_class'] as const,
      registers: [this.registry],
    });
    this.httpErrorsTotal = new Counter({
      name: 'flowforge_http_errors_total',
      help: 'Total HTTP error responses (4xx/5xx) returned by the API.',
      labelNames: ['method', 'route_group', 'status_class'] as const,
      registers: [this.registry],
    });
    this.httpRequestDurationSeconds = new Histogram({
      name: 'flowforge_http_request_duration_seconds',
      help: 'HTTP request latency histogram in seconds.',
      labelNames: ['method', 'route_group', 'status_class'] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });
    this.httpActiveRequests = new Gauge({
      name: 'flowforge_http_active_requests',
      help: 'Currently in-flight HTTP requests in this API process.',
      registers: [this.registry],
    });

    this.workflowRunsStartedTotal = new Counter({
      name: 'flowforge_workflow_runs_started_total',
      help: 'Total durable workflow runs created.',
      labelNames: ['trigger_type'] as const,
      registers: [this.registry],
    });
    this.workflowRunsCompletedTotal = new Counter({
      name: 'flowforge_workflow_runs_completed_total',
      help: 'Total workflow runs finalized into a terminal state.',
      labelNames: ['status'] as const,
      registers: [this.registry],
    });
    this.workflowRunDurationSeconds = new Histogram({
      name: 'flowforge_workflow_run_duration_seconds',
      help: 'Workflow run duration in seconds from creation/start to terminal state.',
      labelNames: ['status'] as const,
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300],
      registers: [this.registry],
    });
    this.nodeExecutionsTotal = new Counter({
      name: 'flowforge_node_executions_total',
      help: 'Total node execution attempts completed by status and node type.',
      labelNames: ['node_type', 'status'] as const,
      registers: [this.registry],
    });
    this.nodeExecutionDurationSeconds = new Histogram({
      name: 'flowforge_node_execution_duration_seconds',
      help: 'Node execution duration in seconds.',
      labelNames: ['node_type', 'status'] as const,
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30, 60],
      registers: [this.registry],
    });
    this.nodeRetriesTotal = new Counter({
      name: 'flowforge_node_retries_total',
      help: 'Total logical node retries scheduled by error class.',
      labelNames: ['error_class'] as const,
      registers: [this.registry],
    });
    this.workerActiveJobs = new Gauge({
      name: 'flowforge_worker_active_jobs',
      help: 'Currently executing workflow node jobs inside this worker process.',
      registers: [this.registry],
    });
    this.workerConcurrencyCapacity = new Gauge({
      name: 'flowforge_worker_concurrency_capacity',
      help: 'Configured per-process worker concurrency slot count.',
      registers: [this.registry],
    });
    this.outboxDispatchedTotal = new Counter({
      name: 'flowforge_outbox_dispatched_total',
      help: 'Total transactional outbox dispatch outcomes.',
      labelNames: ['outcome'] as const,
      registers: [this.registry],
    });
    this.outboxDispatchDelaySeconds = new Histogram({
      name: 'flowforge_outbox_dispatch_delay_seconds',
      help: 'Delay in seconds between outbox availability and enqueue completion.',
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30],
      registers: [this.registry],
    });
    this.leaseRecoveriesTotal = new Counter({
      name: 'flowforge_lease_recoveries_total',
      help: 'Total expired worker lease recoveries handled by the scheduler.',
      labelNames: ['outcome'] as const,
      registers: [this.registry],
    });
    this.staleFenceRejectionsTotal = new Counter({
      name: 'flowforge_stale_fence_rejections_total',
      help: 'Total stale or expired worker completion commits rejected by fencing.',
      registers: [this.registry],
    });
    this.queueToExecutionLatencySeconds = new Histogram({
      name: 'flowforge_queue_to_execution_latency_seconds',
      help: 'Latency in seconds between node READY/outbox creation and worker claim.',
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30],
      registers: [this.registry],
    });

    this.approvalsDecidedTotal = new Counter({
      name: 'flowforge_approvals_decided_total',
      help: 'Total human approval decisions and lifecycle outcomes.',
      labelNames: ['decision', 'outcome'] as const,
      registers: [this.registry],
    });
    this.approvalWaitDurationSeconds = new Histogram({
      name: 'flowforge_approval_wait_duration_seconds',
      help: 'Seconds elapsed between approval request and decision/expiry.',
      labelNames: ['decision'] as const,
      buckets: [1, 5, 15, 30, 60, 300, 900, 1800, 3600],
      registers: [this.registry],
    });
    this.effectsTotal = new Counter({
      name: 'flowforge_effects_total',
      help: 'Total external effect lifecycle transitions by connector, mode, and status.',
      labelNames: ['connector_kind', 'transport_mode', 'status'] as const,
      registers: [this.registry],
    });
    this.connectorDurationSeconds = new Histogram({
      name: 'flowforge_connector_duration_seconds',
      help: 'Connector execution duration in seconds.',
      labelNames: ['connector_kind', 'transport_mode', 'status'] as const,
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30],
      registers: [this.registry],
    });
    this.connectorErrorsTotal = new Counter({
      name: 'flowforge_connector_errors_total',
      help: 'Total connector execution errors by connector kind and error class.',
      labelNames: ['connector_kind', 'error_class'] as const,
      registers: [this.registry],
    });
    this.webhooksTotal = new Counter({
      name: 'flowforge_webhooks_total',
      help: 'Total incoming webhook deliveries by source and outcome.',
      labelNames: ['source', 'outcome'] as const,
      registers: [this.registry],
    });

    this.aiProviderRequestsTotal = new Counter({
      name: 'flowforge_ai_provider_requests_total',
      help: 'Total AI provider calls by provider, mock flag, and outcome.',
      labelNames: ['provider', 'is_mock', 'outcome'] as const,
      registers: [this.registry],
    });
    this.aiProviderDurationSeconds = new Histogram({
      name: 'flowforge_ai_provider_duration_seconds',
      help: 'AI provider call duration in seconds.',
      labelNames: ['provider', 'is_mock'] as const,
      buckets: [0.005, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30],
      registers: [this.registry],
    });
    this.aiTokensTotal = new Counter({
      name: 'flowforge_ai_tokens_total',
      help: 'Total AI tokens recorded by provider, mock flag, and direction.',
      labelNames: ['provider', 'is_mock', 'direction'] as const,
      registers: [this.registry],
    });
    this.aiQuotaRejectionsTotal = new Counter({
      name: 'flowforge_ai_quota_rejections_total',
      help: 'Total AI requests rejected by atomic quota limits.',
      labelNames: ['scope'] as const,
      registers: [this.registry],
    });
    this.aiUnknownUsageSettlementsTotal = new Counter({
      name: 'flowforge_ai_unknown_usage_settlements_total',
      help: 'Total abandoned or uncertain AI usage reservations settled conservatively.',
      labelNames: ['provider', 'is_mock'] as const,
      registers: [this.registry],
    });
    this.agentStepsTotal = new Counter({
      name: 'flowforge_agent_steps_total',
      help: 'Total durable agent steps recorded by kind and status.',
      labelNames: ['kind', 'status'] as const,
      registers: [this.registry],
    });
    this.aiToolPolicyViolationsTotal = new Counter({
      name: 'flowforge_ai_tool_policy_violations_total',
      help: 'Total blocked AI tool or output policy violations.',
      registers: [this.registry],
    });
    this.mcpCallsTotal = new Counter({
      name: 'flowforge_mcp_calls_total',
      help: 'Total MCP read-only tool invocations by tool name and outcome.',
      labelNames: ['tool', 'outcome'] as const,
      registers: [this.registry],
    });
    this.mcpCallDurationSeconds = new Histogram({
      name: 'flowforge_mcp_call_duration_seconds',
      help: 'MCP tool call latency in seconds.',
      labelNames: ['tool'] as const,
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15],
      registers: [this.registry],
    });

    this.dbOutboxPending = new Gauge({
      name: 'flowforge_db_outbox_pending',
      help: 'Authoritative PostgreSQL count of PENDING outbox records.',
      registers: [this.registry],
    });
    this.dbOutboxFailed = new Gauge({
      name: 'flowforge_db_outbox_failed',
      help: 'Authoritative PostgreSQL count of FAILED outbox records.',
      registers: [this.registry],
    });
    this.dbNodeRuns = new Gauge({
      name: 'flowforge_db_node_runs',
      help: 'Authoritative PostgreSQL count of active/pending node runs by status.',
      labelNames: ['status'] as const,
      registers: [this.registry],
    });
    this.dbApprovals = new Gauge({
      name: 'flowforge_db_approvals',
      help: 'Authoritative PostgreSQL count of approvals by status.',
      labelNames: ['status'] as const,
      registers: [this.registry],
    });
    this.dbEffectsUnresolved = new Gauge({
      name: 'flowforge_db_effects_unresolved',
      help: 'Authoritative PostgreSQL count of unresolved external effects (IN_FLIGHT or NEEDS_REVIEW).',
      registers: [this.registry],
    });
    this.dbEffects = new Gauge({
      name: 'flowforge_db_effects',
      help: 'Authoritative PostgreSQL count of external effects by status.',
      labelNames: ['status'] as const,
      registers: [this.registry],
    });
  }

  updateDurableGauges(snapshot: DurableMetricsSnapshot): void {
    this.dbOutboxPending.set(snapshot.outboxPending);
    this.dbOutboxFailed.set(snapshot.outboxFailed);
    this.dbEffectsUnresolved.set(snapshot.effectsUnresolved);

    this.dbNodeRuns.reset();
    for (const [status, count] of Object.entries(snapshot.nodeRunsByStatus)) {
      this.dbNodeRuns.labels(status).set(count);
    }
    this.dbApprovals.reset();
    for (const [status, count] of Object.entries(snapshot.approvalsByStatus)) {
      this.dbApprovals.labels(status).set(count);
    }
    this.dbEffects.reset();
    for (const [status, count] of Object.entries(snapshot.effectsByStatus)) {
      this.dbEffects.labels(status).set(count);
    }
  }

  async renderPrometheus(): Promise<string> {
    return this.registry.metrics();
  }
}

export function verifyMetricsBearerToken(
  authHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!expectedToken) return true;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const presented = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isStrictLoopbackAddress(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  const ip = rawIp.trim().replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1';
}

export function isPrivateScrapeAddress(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  const ip = rawIp.trim().replace(/^::ffff:/, '');
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) {
    return true;
  }
  const match = /^172\.(\d+)\./.exec(ip);
  if (match) {
    const secondOctet = Number(match[1]);
    return secondOctet >= 16 && secondOctet <= 31;
  }
  return false;
}

export function isLoopbackOrPrivateScrapeAddress(rawIp: string | undefined): boolean {
  return isStrictLoopbackAddress(rawIp) || isPrivateScrapeAddress(rawIp);
}

const TRUSTED_SCRAPE_HOSTNAMES = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  'host.docker.internal',
]);

const RFC1123_HOSTNAME_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function parseTrustedScrapeHostnames(entries: readonly string[] | undefined): Set<string> {
  const allowed = new Set(TRUSTED_SCRAPE_HOSTNAMES);
  if (!entries) return allowed;
  for (const raw of entries) {
    const normalized = raw.trim().toLowerCase();
    if (
      normalized.length > 0 &&
      normalized.length <= 253 &&
      RFC1123_HOSTNAME_REGEX.test(normalized)
    ) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

function parseHostnameFromHostHeader(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    return closeIdx === -1 ? trimmed : trimmed.slice(0, closeIdx + 1);
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
}

function getHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name.toLowerCase()] ?? headers[name];
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return raw;
}

const FORBIDDEN_SCRAPE_HEADERS = [
  'origin',
  'referer',
  'cookie',
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'x-forwarded-host',
  'sec-fetch-site',
  'sec-fetch-mode',
] as const;

function normalizeIpAddress(rawIp: string | undefined): string | null {
  if (!rawIp) return null;
  const normalized = rawIp
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, '');
  return normalized.length > 0 ? normalized : null;
}

export interface MetricsScrapeAuthInput {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly remoteAddress: string | undefined;
  readonly localAddress?: string;
  readonly expectedToken: string;
  readonly bindHost: string;
  readonly nodeEnv?: string;
  readonly additionalTrustedHosts?: readonly string[];
  readonly allowSelfIpHost?: boolean;
}

export type MetricsScrapeAuthResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly status: 401 | 403; readonly message: string };

/**
 * Enforces strict defense-in-depth access control for Prometheus scrape endpoints:
 * - Rejects browser, cookie, and proxy/forwarding headers (`403`).
 * - Restricts `Host` to loopback or Docker host-gateway names (`403`).
 * - Restricts remote socket address to loopback or RFC1918 private subnets (`403`).
 * - Requires `Authorization: Bearer <METRICS_SCRAPE_TOKEN>` whenever ANY of these hold:
 *   - `METRICS_SCRAPE_TOKEN` is configured,
 *   - `NODE_ENV === 'production'`,
 *   - process is bound to a non-loopback interface (e.g. `0.0.0.0`),
 *   - requester is NOT strict loopback (`127.0.0.1` / `::1`).
 *   If auth is required and no token is configured, fails closed with `403`.
 */
export function authorizeMetricsScrapeRequest(
  input: MetricsScrapeAuthInput,
): MetricsScrapeAuthResult {
  for (const headerName of FORBIDDEN_SCRAPE_HEADERS) {
    const val = getHeaderValue(input.headers, headerName);
    if (typeof val === 'string' && val.trim().length > 0) {
      return {
        allowed: false,
        status: 403,
        message: 'Metrics endpoint rejects browser, cookie, and forwarded requests.',
      };
    }
  }

  const trustedHosts = parseTrustedScrapeHostnames(input.additionalTrustedHosts);
  const hostHeader = getHeaderValue(input.headers, 'host');
  if (typeof hostHeader === 'string' && hostHeader.trim().length > 0) {
    const hostname = parseHostnameFromHostHeader(hostHeader);
    const selfIp = normalizeIpAddress(input.localAddress);
    const isExactPrivateSelfIp =
      input.allowSelfIpHost === true &&
      selfIp !== null &&
      hostname === selfIp &&
      isPrivateScrapeAddress(selfIp);
    if (!trustedHosts.has(hostname) && !isExactPrivateSelfIp) {
      return {
        allowed: false,
        status: 403,
        message: 'Metrics endpoint rejects untrusted Host headers.',
      };
    }
  }

  const isLoopback = isStrictLoopbackAddress(input.remoteAddress);
  const isPrivate = isPrivateScrapeAddress(input.remoteAddress);
  if (!isLoopback && !isPrivate) {
    return {
      allowed: false,
      status: 403,
      message: 'Metrics endpoint is restricted to loopback/internal scraper networks.',
    };
  }

  const normalizedBind = input.bindHost.trim().toLowerCase();
  const isLoopbackBind = normalizedBind === '127.0.0.1' || normalizedBind === '::1';
  const authRequired =
    input.expectedToken.length > 0 ||
    input.nodeEnv === 'production' ||
    !isLoopbackBind ||
    !isLoopback;

  if (authRequired) {
    if (input.expectedToken.length === 0) {
      return {
        allowed: false,
        status: 403,
        message: 'Non-loopback or production metrics scraping requires METRICS_SCRAPE_TOKEN.',
      };
    }
    const authHeader = getHeaderValue(input.headers, 'authorization');
    if (!verifyMetricsBearerToken(authHeader, input.expectedToken)) {
      return {
        allowed: false,
        status: 401,
        message: 'Invalid or missing metrics scrape token.',
      };
    }
  }

  return { allowed: true };
}

export interface LoopbackMetricsServerOptions {
  readonly port: number;
  readonly host?: string;
  readonly token?: string;
  readonly nodeEnv?: string;
  readonly additionalTrustedHosts?: readonly string[];
  readonly allowSelfIpHost?: boolean;
  readonly metrics: FlowForgeMetrics;
  readonly logger: Logger;
}

export async function startLoopbackMetricsServer(
  options: LoopbackMetricsServerOptions,
): Promise<{ server: Server; close: () => Promise<void> }> {
  const host = options.host ?? '127.0.0.1';
  const expectedToken = options.token ?? '';

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET' || urlPath !== '/metrics') {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
    const auth = authorizeMetricsScrapeRequest({
      headers: req.headers,
      remoteAddress: req.socket.remoteAddress,
      localAddress: req.socket.localAddress,
      expectedToken,
      bindHost: host,
      nodeEnv: options.nodeEnv,
      additionalTrustedHosts: options.additionalTrustedHosts,
      allowSelfIpHost: options.allowSelfIpHost,
    });
    if (!auth.allowed) {
      res.statusCode = auth.status;
      res.setHeader('Cache-Control', 'no-store');
      res.end(auth.message);
      return;
    }
    try {
      const body = await options.metrics.renderPrometheus();
      res.statusCode = 200;
      res.setHeader('Content-Type', options.metrics.registry.contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.end(body);
    } catch {
      res.statusCode = 500;
      res.end('Metrics collection failed');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => resolve());
  });

  options.logger.info(
    {
      event: 'metrics_server_started',
      host,
      port: options.port,
      authRequired:
        expectedToken.length > 0 ||
        options.nodeEnv === 'production' ||
        (host !== '127.0.0.1' && host !== '::1'),
    },
    'Prometheus metrics server listening',
  );

  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
