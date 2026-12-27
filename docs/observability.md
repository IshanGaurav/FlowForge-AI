# FlowForge AI — Observability & Monitoring Guide

Phase 9 adds a zero-cost, self-hostable observability stack across `apps/api`, `apps/worker`, `apps/scheduler`, and `apps/web`, while keeping core workflow execution 100% functional when monitoring is disabled or stopped.

## 1. Architecture Overview

| Layer                   | Component                                                  | Access Scope                             | Default State        |
| ----------------------- | ---------------------------------------------------------- | ---------------------------------------- | -------------------- |
| **Product Metrics UI**  | Next.js `/observability` + `/api/v1/workspaces/:wid/obs*`  | Workspace-scoped RBAC (`workflows:read`) | Always on            |
| **Structured Logging**  | Pino + recursive redaction + OTel `traceId`/`spanId` mixin | Process stdout (redacted)                | Always on            |
| **Distributed Tracing** | OpenTelemetry v3 SDK + OTLP/HTTP -> Jaeger `2.9.0`         | Loopback `127.0.0.1:16686`               | `OTEL_ENABLED=false` |
| **Infra Metrics**       | `prom-client` -> Prometheus `v3.5.0` -> Grafana `12.1.1`   | Loopback `127.0.0.1:9090` / `:3001`      | Optional profile     |

## 2. Distributed Tracing (OpenTelemetry + W3C)

- **Context propagation:** Validated incoming `traceparent` headers are extracted in `RequestLoggingInterceptor`, echoed in `X-Trace-Id`, stored on `workflow_runs.{trace_id, traceparent}`, propagated by `OutboxDispatcher` inside the BullMQ job payload, and consumed by `WorkflowNodeProcessor`.
- **Parent-child vs Span Links:**
  - Initial execution (`attemptNo === 1`) links as a **parent-child span** so `API -> Outbox -> Worker` forms one unified trace.
  - Retries and lease recoveries attach a **Span Link** to the original run `traceparent` so spans never stay open across backoff windows or human approval pauses.
- **Fault isolation:** `FaultIsolatingExporter` suppresses collector connection errors and enforces a 3-second export timeout so an unreachable Jaeger endpoint never breaks workflow execution.
- **Attribute sanitization:** `sanitizeSpanAttributes()` drops sensitive keys (`authorization`, `cookie`, `secret`, `token`, `password`, `prompt`, etc.), redacts secret patterns, and caps attribute counts (32) and string length (256).

## 3. Prometheus Metrics Catalog & Cardinality Policy

Allowed labels are strictly bounded enumerations—**never** `workspace_id`, `run_id`, `workflow_id`, `user_id`, `credential_id`, raw paths, or raw error messages.

| Metric                                         | Type      | Labels                                  | Owner           |
| ---------------------------------------------- | --------- | --------------------------------------- | --------------- |
| `flowforge_http_requests_total`                | Counter   | `method`, `route_group`, `status_class` | API             |
| `flowforge_http_errors_total`                  | Counter   | `method`, `route_group`, `status_class` | API             |
| `flowforge_http_request_duration_seconds`      | Histogram | `method`, `route_group`, `status_class` | API             |
| `flowforge_http_active_requests`               | Gauge     | —                                       | API             |
| `flowforge_workflow_runs_started_total`        | Counter   | `trigger_type`                          | API / Scheduler |
| `flowforge_node_executions_total`              | Counter   | `node_type`, `status`                   | Worker          |
| `flowforge_node_execution_duration_seconds`    | Histogram | `node_type`, `status`                   | Worker          |
| `flowforge_node_retries_total`                 | Counter   | `error_class`                           | Worker          |
| `flowforge_worker_active_jobs`                 | Gauge     | —                                       | Worker          |
| `flowforge_stale_fence_rejections_total`       | Counter   | —                                       | Worker          |
| `flowforge_outbox_dispatched_total`            | Counter   | `outcome`                               | Scheduler       |
| `flowforge_outbox_dispatch_delay_seconds`      | Histogram | —                                       | Scheduler       |
| `flowforge_webhooks_total`                     | Counter   | `source`, `outcome`                     | API             |
| `flowforge_ai_provider_requests_total`         | Counter   | `provider`, `is_mock`, `outcome`        | Worker          |
| `flowforge_ai_provider_duration_seconds`       | Histogram | `provider`, `is_mock`                   | Worker          |
| `flowforge_ai_tokens_total`                    | Counter   | `provider`, `is_mock`, `direction`      | Worker          |
| `flowforge_ai_quota_rejections_total`          | Counter   | `scope`                                 | Worker          |
| `flowforge_ai_unknown_usage_settlements_total` | Counter   | `provider`, `is_mock`                   | Worker          |
| `flowforge_agent_steps_total`                  | Counter   | `kind`, `status`                        | Worker          |
| `flowforge_ai_tool_policy_violations_total`    | Counter   | —                                       | Worker          |
| `flowforge_mcp_calls_total`                    | Counter   | `tool`, `outcome`                       | Worker          |
| `flowforge_mcp_call_duration_seconds`          | Histogram | `tool`                                  | Worker          |
| `flowforge_db_outbox_pending`                  | Gauge     | —                                       | API (5s DB TTL) |
| `flowforge_db_outbox_failed`                   | Gauge     | —                                       | API (5s DB TTL) |
| `flowforge_db_node_runs`                       | Gauge     | `status`                                | API (5s DB TTL) |
| `flowforge_db_approvals`                       | Gauge     | `status`                                | API (5s DB TTL) |
| `flowforge_db_effects_unresolved`              | Gauge     | —                                       | API (5s DB TTL) |
| `flowforge_db_effects`                         | Gauge     | `status`                                | API (5s DB TTL) |

> **Dependency note:** `prom-client@15.1.3` is deprecated on npm (`"prom-client has been replaced by @prometheus-io/client"`) while reporting **zero known security vulnerabilities** in `pnpm audit`. Retaining the pinned version avoids an unnecessary metrics rewrite during Phase 9.1; migrating to `@prometheus-io/client` or `@opentelemetry/sdk-metrics` is tracked as future maintenance.

## 4. Security Trust Boundary & Running the Optional Monitoring Profile Locally (INR 0)

- **Web proxy block:** Next.js explicitly blocks `/api/v1/metrics` with HTTP `403` (`apps/web/src/app/api/v1/metrics/route.ts`) before any rewrite runs.
- **Strict loopback dev mode:** Unauthenticated scraping is permitted **only** when bound to `127.0.0.1`/`::1`, called from strict loopback (`127.0.0.1`/`::1`), in non-production (`NODE_ENV !== 'production'`), with zero browser/cookie/forwarding headers and a trusted `Host`.
- **Non-loopback / Docker / Production mode:** Binding to `0.0.0.0`, receiving scrapes from Docker/RFC1918 private IPs, or running with `NODE_ENV=production` **requires** `METRICS_SCRAPE_TOKEN` (fails closed with `403` if unset, `401` if invalid/missing). Never expose Jaeger, Prometheus, Grafana, or `/metrics` publicly; use TLS + reverse-proxy auth/mTLS in production.

Monitoring is **optional** and disabled by default. Core workflows execute identically with monitoring stopped.

```powershell
# 1. Generate a temporary gitignored metrics scrape token & Grafana password in your shell session
$tok = [Convert]::ToBase64String((1..24 | ForEach-Object { Get-Random -Maximum 256 }))
Set-Content -Path infra/monitoring/prometheus/.metrics_scrape_token -Value $tok -NoNewline
$env:METRICS_SCRAPE_TOKEN = $tok
$env:GRAFANA_ADMIN_PASSWORD = "<strong-local-password>"
docker compose --profile monitoring up -d
```

Then start the app processes with telemetry enabled:

```powershell
$env:OTEL_ENABLED = "true"
$env:OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318/v1/traces"
$env:API_HOST = "0.0.0.0"
$env:METRICS_BIND_HOST = "0.0.0.0"
$env:WORKER_METRICS_PORT = "9464"
$env:SCHEDULER_METRICS_PORT = "9465"
```

Local UIs (loopback-only):

- **Jaeger UI:** `http://127.0.0.1:16686`
- **Prometheus UI:** `http://127.0.0.1:9090`
- **Grafana UI:** `http://127.0.0.1:3001` (user `flowforge_ops` or `GRAFANA_ADMIN_USER`, anonymous access disabled)

Stop monitoring at any time without affecting PostgreSQL, Valkey, or workflow execution:

```powershell
docker compose --profile monitoring stop jaeger prometheus grafana
```

## 5. Provisioned Dashboards & Alerts

- `infra/monitoring/grafana/provisioning/dashboards/flowforge-platform-overview.json`
- `infra/monitoring/grafana/provisioning/dashboards/flowforge-ai-approvals-effects.json`
- `infra/monitoring/prometheus/alerts.yml` (outbox backlog, stale fence rejections, unresolved effects, elevated API 5xx error rate, AI quota rejections, unknown usage settlements).
