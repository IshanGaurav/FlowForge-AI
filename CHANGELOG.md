# Changelog

All notable changes to **FlowForge AI** are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.0.0] — Draft Release Notes (Unpublished)

> **Status:** Draft prepared in Phase 11 for maintainer review. No Git tag or GitHub release has been created or published.
> **Budget:** INR 0 additional expenditure. Live external writes, hosted AI providers, Ollama, and external telemetry export remain disabled by default.
> **AI Evaluation Disclosure:** **LIVE MODEL QUALITY: NOT VERIFIED** (offline evaluation uses deterministic mock provider).

### Summary

FlowForge AI v1.0.0 delivers a complete, self-hostable engineering-operations automation platform featuring an independently implemented durable DAG execution engine, React Flow visual studio, encrypted credential vault, signed webhooks and UTC cron scheduling, bounded agentic AI runtime with real MCP stdio integration, exact-action human approvals, OpenTelemetry/Prometheus/Grafana observability, hardened non-root Docker images, reproducible k6 benchmarks, and full automated verification.

### Phase-by-Phase History

#### Phase 11 — Final Acceptance, Release Docs, Demos & Portfolio Readiness

- Audited all original requirements (`FR01–FR20`) and nonfunctional targets in [docs/final-acceptance-matrix.md](docs/final-acceptance-matrix.md).
- Captured 11 real high-DPI product screenshots across Demos A & B in `docs/assets/screenshots/`.
- Rewrote [README.md](README.md) as final product documentation and updated [docs/architecture.md](docs/architecture.md) with 19 Mermaid diagrams covering all 21 Prisma models.
- Added [docs/demo-guide.md](docs/demo-guide.md), [docs/release-runbook.md](docs/release-runbook.md), [docs/portfolio-guide.md](docs/portfolio-guide.md), [docs/interview-guide.md](docs/interview-guide.md), [SECURITY.md](SECURITY.md), `CHANGELOG.md`, and automated markdown link checking (`scripts/check-doc-links.mjs`).

#### Phase 10 & 10.1 — Containerization, Security Hardening, Benchmarking & Scaling

- Added multi-stage non-root `infra/docker/Dockerfile` (`migrate`, `api`, `worker`, `scheduler`, `web`) on pinned `node:24.24.0-slim` and `pnpm@12.30.1`.
- Removed unused base-image `npm`, `npx`, and `corepack` from runtime images, eliminating all 22 fixable Trivy `HIGH` advisories (`0` fixable vulnerabilities across all 5 targets).
- Replaced build-time Next.js `rewrites()` with a hardened runtime same-origin API proxy (`apps/web/src/app/api/v1/[...path]/route.ts`) supporting single-image deployment, traversal/encoded-metrics blocking, forwarding-header stripping, `1 MiB` body cap (`413`), and `30 s` timeout (`504`).
- Added `METRICS_ADDITIONAL_TRUSTED_HOSTS` and `METRICS_ALLOW_SELF_IP_HOST` enabling per-replica Prometheus `dns_sd_configs` scraping (`5/5` targets `up` with `--scale worker=2`) without relaxing bearer auth or `Host` validation.
- Added canonical `docker-compose.full.yml`, isolated `infra/docker-compose.isolated.yml`, secret generator `scripts/generate-deploy-env.mjs`, CI `container-build-and-smoke` job, and reproducible `grafana/k6:1.0.0` benchmark & recovery suite (`benchmarks/`).
- Verified production HTTPS authentication (`Secure; HttpOnly; SameSite=Lax`), disposable `pg_dump`/`psql` backup & restore, dual idempotency, single- vs multi-workspace scaling (`1.15x` avg speedup across 4 workspaces), and container recovery Experiments A–D (`2.66–9.04 s`).

#### Phase 9 & 9.1 — Security, Observability, Monitoring & AI Evaluation v2

- Added OpenTelemetry distributed tracing (`API -> Outbox -> Worker`, W3C `traceparent` persistence, retry Span Links, `FaultIsolatingExporter`) and recursive secret redaction across logs, errors, and spans.
- Added bounded-cardinality Prometheus metrics, authenticated scrape controls, optional Docker Compose `monitoring` profile (`jaegertracing/jaeger:2.9.0`, `prom/prometheus:v3.5.0`, `grafana/grafana:12.1.1`), workspace `/observability` UI, and STRIDE [docs/threat-model.md](docs/threat-model.md).
- Added expanded independently labeled `dataset-v2.json` (126 cases: `52.8%` mock accuracy, `100%` schema & adversarial safety) alongside preserved `dataset-v1.json` (30 cases: `96.0%`), plus `>= 80%` critical engine coverage gate (`pnpm test:coverage:engine`).

#### Phase 8 & 8.1 — Human-in-the-Loop Approvals, Governance & Audit Trails

- Implemented durable exact-action `Approval` records bound via canonical SHA-256 proposal digest, RBAC (`OWNER`/`APPROVER` only), expiry/invalidation/cancellation races, connector authorization trust boundary, safe reruns requiring fresh approval, and `/approvals` + `/audit` UIs.

#### Phase 7 & 7.1 — Agentic AI Runtime, MCP, Quotas & Secret Scanning

- Implemented multi-provider LLM abstraction (`mock`, optional `gemini`/`groq`/`ollama`), durable checkpointed agent runner, real official MCP stdio client/server (`flowforge-ops` read-only tools), atomic PostgreSQL token quota reservations with conservative unknown-usage settlement, `/usage` UI, and permanent Gitleaks v8.30.1 staged-index secret scanning (`pnpm security:secrets`).

#### Phase 6 — Credentials, Webhooks, Schedules & External Effects

- Implemented AES-256-GCM encrypted credential vault with key rotation, DNS-pinned SSRF-safe HTTP/GitHub/Slack connectors, raw-body HMAC-SHA256 GitHub webhooks with deduplication, durable UTC cron scheduler, external `Effect` ledger with read-only reconciliation (`NEEDS_REVIEW` safety), and workflow templates.

#### Phase 5 — Visual Workflow Studio & Real-Time SSE

- Implemented React Flow visual workflow editor (`@xyflow/react`) with searchable palette, custom nodes, edge/config inspector, separate draft layout persistence, optimistic concurrency (`409`), unbuffered same-origin SSE proxy with `Last-Event-ID` catch-up, and Playwright E2E suite.

#### Phase 4 — Custom Durable Workflow Execution Engine

- Implemented PostgreSQL-authoritative `WorkflowRun`, `NodeRun`, `EdgeRun`, `NodeAttempt`, `Outbox`, and `ExecutionEvent` state machines; `OutboxDispatcher` and `RecoveryReconciler`; BullMQ worker claiming with monotonic fencing tokens and lease heartbeats; cluster-wide per-workspace concurrency advisory locks; parallel fan-out/join & skipped-branch propagation; cooperative cancellation; and child-worker `SIGKILL` crash experiments.

#### Phase 3 — Auth, Multi-Tenancy, RBAC, Workflows & DAG Validation

- Implemented Argon2id registration/login, opaque SHA-256-hashed PostgreSQL sessions, CSRF HMAC protection, `OriginCheckGuard`, fail-closed Valkey rate limiting, workspace RBAC (`OWNER`/`EDITOR`/`APPROVER`/`VIEWER`), immutable `WorkflowVersion` snapshots with 3-column FK & immutability trigger, and Kahn `O(V+E)` DAG validation.

#### Phase 2 — Monorepo, Infrastructure, Database & CI Foundation

- Established pnpm workspace monorepo (`apps/*`, `packages/*`), strict TypeScript, ESLint import boundaries, Prettier, Docker Compose (PostgreSQL `17.12-alpine`, Valkey `8.1.13-alpine`), Prisma `7.10.1` + BullMQ `6.9.2` security upgrades, zero-advisory `pnpm audit`, and GitHub Actions CI.

#### Phase 1 — Requirements & System Design

- Authored [docs/FlowForge_AI_Phase_1_Specification.md](docs/FlowForge_AI_Phase_1_Specification.md) defining `FR01–FR20`, NFR targets, HLD/LLD, security principles, and strict INR 0 budget.
