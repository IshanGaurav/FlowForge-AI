# ADR-020: Prometheus & Grafana Monitoring with Bounded Label Cardinality

- **Status:** Accepted (Phase 9)
- **Date:** 2026-12-27

## Context

FlowForge AI needs operational visibility into HTTP throughput/latency, worker execution health, outbox lag, approval backlogs, unresolved external effects, and AI/MCP usage without incurring paid SaaS costs or causing Prometheus time-series cardinality explosions.

## Decision

1. **Dual-layer metrics strategy:**
   - **Infrastructure & runtime metrics (Prometheus + Grafana):** Optional Docker Compose `monitoring` profile using pinned `prom/prometheus:v3.5.0` and `grafana/grafana:12.1.1` bound exclusively to `127.0.0.1`. `GRAFANA_ADMIN_PASSWORD` is mandatory with no committed default.
   - **Workspace-scoped product observability (`/observability`):** Authenticated Next.js view backed by PostgreSQL queries scoped strictly to `workspaceId` so ordinary tenants never access global infrastructure dashboards or cross-tenant metrics.
2. **Strictly bounded Prometheus labels:** All counters, histograms, and gauges forbid `workspace_id`, `run_id`, `workflow_id`, `user_id`, `credential_id`, raw URLs, or error messages as labels. HTTP routes collapse via `normalizeRouteGroup()` into a fixed 14-value enum; HTTP statuses collapse into `1xx`–`5xx`.
3. **Authoritative durable gauge ownership:** Cluster-wide counts (`flowforge_db_outbox_pending`, `flowforge_db_outbox_failed`, `flowforge_db_node_runs`, `flowforge_db_approvals`, `flowforge_db_effects_unresolved`, `flowforge_db_effects`) are refreshed from PostgreSQL on a 5-second TTL by the API `MetricsService` only—never emitted per worker—so horizontal scaling cannot double-count backlog metrics.
4. **Scrape endpoint protection:** `authorizeMetricsScrapeRequest()` (shared by `GET /api/v1/metrics` and worker/scheduler `/metrics`) rejects browser/cookie/forwarding headers (`Origin`, `Referer`, `Cookie`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `X-Forwarded-Host`, `Sec-Fetch-Site`, `Sec-Fetch-Mode`) with `403`, validates `Host` (`127.0.0.1`, `localhost`, `[::1]`, `host.docker.internal`), restricts remote IPs to loopback/RFC1918 private subnets, and **requires `Authorization: Bearer <METRICS_SCRAPE_TOKEN>`** whenever `METRICS_SCRAPE_TOKEN` is set, `NODE_ENV === 'production'`, `bindHost` is non-loopback (`0.0.0.0`), or the requester is not strict loopback (`403` fail-closed if unset; `401` if invalid). Docker Prometheus mounts a gitignored token file via `credentials_file: /run/secrets/metrics_scrape_token`. The Next.js App Router explicitly blocks `/api/v1/metrics` with `403` before rewrites. Worker and scheduler metrics listeners default to `PORT=0` and bind `127.0.0.1`.
5. **Known dependency note:** `prom-client@15.1.3` is marked deprecated on npm (`"prom-client has been replaced by @prometheus-io/client"`) while reporting zero known security vulnerabilities under `pnpm audit`. Retaining the pinned version avoids an unnecessary metrics-stack rewrite during Phase 9.1 hardening; migrating to `@prometheus-io/client` or `@opentelemetry/sdk-metrics` is tracked for a future maintenance pass.

## Consequences

- **Positive:** Strictly bounded memory footprint in Prometheus, zero cross-tenant leakage in both Prometheus and `/observability`, and zero cost (local open-source stack).
- **Negative:** Per-workspace deep dives intentionally live in PostgreSQL-backed `/observability` rather than Grafana labels.
