# FlowForge AI

[![CI](https://github.com/IshanGaurav/FlowForge-AI/actions/workflows/ci.yml/badge.svg)](https://github.com/IshanGaurav/FlowForge-AI/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-24.24.0-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9.3-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)
![Valkey](https://img.shields.io/badge/Valkey-8.1-DC382D)
![Cost](https://img.shields.io/badge/Additional%20Cost-INR%200-brightgreen)

**An original, self-hostable Agentic Workflow & Durable Execution Platform built for engineering operations.**

FlowForge AI combines a visual DAG workflow studio, a custom PostgreSQL-authoritative execution engine with lease fencing and transactional outbox recovery, encrypted multi-tenant integrations, a bounded AI agent harness using the official Model Context Protocol (MCP) SDK, exact-action human-in-the-loop approvals, and OpenTelemetry/Prometheus observability — engineered end-to-end at **INR 0 additional expenditure**.

> **Honest Scope Statement:** FlowForge AI is an original software-engineering portfolio platform (not a commercial SaaS product and not a clone of n8n, Zapier, or Make). It has zero production traffic, zero revenue, and zero paid cloud dependencies. Real hosted AI providers (`AI_HOSTED_PROVIDERS_ENABLED=false`), local Ollama (`OLLAMA_ENABLED=false`), live external writes (`CONNECTOR_LIVE_WRITES_ENABLED=false`), and external OTLP export (`OTEL_ENABLED=false`) remain **disabled by default**. All AI demonstrations and offline evaluations run against the explicitly labeled deterministic **MOCK** provider (**`LIVE MODEL QUALITY: NOT VERIFIED`**).

---

## Table of Contents

1. [Project Vision & Engineering Goals](#1-project-vision--engineering-goals)
2. [Key Capabilities](#2-key-capabilities)
3. [Product Screenshots](#3-product-screenshots)
4. [High-Level Architecture](#4-high-level-architecture)
5. [Core Architectural Guarantees](#5-core-architectural-guarantees)
6. [Technology Stack](#6-technology-stack)
7. [Repository Structure](#7-repository-structure)
8. [Prerequisites & Zero-Cost Policy](#8-prerequisites--zero-cost-policy)
9. [Quick Start (Host Development)](#9-quick-start-host-development)
10. [Full-Stack Container Deployment](#10-full-stack-container-deployment)
11. [Automated Demonstrations (Demos A, B & C)](#11-automated-demonstrations-demos-a-b--c)
12. [API Surface & OpenAPI Documentation](#12-api-surface--openapi-documentation)
13. [Reliability, Recovery & External Effects](#13-reliability-recovery--external-effects)
14. [AI Runtime, MCP & Offline Evaluation](#14-ai-runtime-mcp--offline-evaluation)
15. [Security & Secret Management](#15-security--secret-management)
16. [Verified Results (Tests, Coverage, Benchmarks & Scans)](#16-verified-results-tests-coverage-benchmarks--scans)
17. [Documentation Index](#17-documentation-index)
18. [Known Limitations & Non-Claims](#18-known-limitations--non-claims)
19. [Future Scope](#19-future-scope)
20. [Contributing & License Status](#20-contributing--license-status)

---

## 1. Project Vision & Engineering Goals

Modern engineering operations teams need automation that can triage issues, correlate PR/CI checks, draft responses, and perform governed external actions **without** blindly trusting LLM outputs or losing execution state when a worker crashes.

FlowForge AI demonstrates how to build that substrate from first principles:

- **PostgreSQL as the sole authoritative durable state** (never trusting in-memory queue state for correctness).
- **Explicit crash-recovery invariants** tested with real child-worker `SIGKILL` processes and disposable Valkey `FLUSHALL` outages.
- **Least-privilege multi-tenancy and exact-action human approvals** bound to canonical SHA-256 proposal digests.
- **Honest AI engineering** with strict zero-cost boundaries, deterministic offline evaluation, and explicit separation between mock testing and live model quality.

## 2. Key Capabilities

- **Visual Workflow Studio (`@xyflow/react`)** — Drag-and-drop node palette, typed configuration panels, labeled handles, inline Kahn `O(V+E)` DAG validation, optimistic draft revision locking (`HTTP 409`), separate layout persistence (layout drags never alter the semantic SHA-256 workflow digest), and secondary JSON view.
- **Custom Durable Execution Engine** — Immutable `WorkflowVersion` snapshots, `WorkflowRun` / `NodeRun` / `EdgeRun` / `NodeAttempt` / `ExecutionEvent` lifecycle, fan-out/join, conditional routing with `SKIPPED` cascade, cooperative cancellation, transactional outbox (`SKIP LOCKED`), monotonic fencing tokens, and cluster-wide per-workspace concurrency caps via PostgreSQL advisory locks.
- **Multi-Tenancy, Auth & RBAC** — Argon2id password hashing, opaque 256-bit CSPRNG sessions stored SHA-256 hashed in PostgreSQL, session-bound HMAC CSRF protection, `OriginCheckGuard`, fail-closed Valkey rate limiting, 4 roles (`OWNER`, `EDITOR`, `APPROVER`, `VIEWER`), and composite tenant foreign keys across all 21 database models.
- **Triggers & Secure Integrations** — Scoped manual idempotency keys (`202` replay / `409` mismatch), raw-body HMAC-SHA256 GitHub webhooks with delivery deduplication, atomic 5-field UTC cron scheduling, AES-256-GCM credential vault with AAD and key rotation, DNS-pinned SSRF-safe HTTP connector, GitHub/Slack connectors (fixture mode enabled; live writes gated off), and durable `Effect` ledger reconciliation.
- **Bounded Agentic AI & MCP** — Typed 4-provider LLM abstraction (`gemini`, `groq`, `ollama`, `mock`), `DurableAgentRunner` checkpointing every step in `agent_steps`, atomic PostgreSQL `UsageReservation` global/workspace quotas (zero paid fallback), and real `@modelcontextprotocol/sdk` stdio client/server (`flowforge-ops`) exposing allowlisted read-only tools.
- **Exact-Action Human Approvals** — Durable `WAITING_APPROVAL` pause holding zero worker leases, canonical SHA-256 `proposalDigest` bound to destination/credential version/transport mode, atomic decision race handling (`APPROVE` vs `REJECT`/`EXPIRE`/`CANCEL`/role revoke), and immutable audit trails.
- **Observability & Evaluation** — Same-origin unbuffered SSE streaming with `Last-Event-ID` catch-up, OpenTelemetry W3C trace context propagation + `FaultIsolatingExporter`, Pino recursive secret redaction, bounded-cardinality Prometheus metrics + optional Grafana/Jaeger profile, and versioned offline evaluation datasets (`v1.0.0` & `v2.0.0`).

## 3. Product Screenshots

All screenshots below are real `1440×900` captures produced automatically by [`scripts/capture-phase11-demo.mjs`](scripts/capture-phase11-demo.mjs) against the isolated containerized FlowForge AI stack (`flowforge-isolated`, synthetic demo fixtures, zero real secrets).

|                                    Visual Workflow Studio (Demo B Parallel DAG)                                     |                                 Execution Graph & Node Inspector (Demo A)                                  |
| :-----------------------------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------------------------------: |
| ![Visual Workflow Studio showing Demo B parallel DAG and join node](docs/assets/screenshots/03-workflow-studio.png) | ![Execution graph and node inspector for Demo A](docs/assets/screenshots/05-execution-graph-inspector.png) |

|                                 Exact-Action Human Approvals Queue (Demo A)                                  |                             Observability & Offline AI Evaluation Dashboard                             |
| :----------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------: |
| ![Approvals inbox showing canonical SHA-256 proposal digest](docs/assets/screenshots/09-approvals-queue.png) | ![Observability dashboard with mock AI eval transparency](docs/assets/screenshots/11-observability.png) |

<details>
<summary>View all 7 additional screenshots (Login, Dashboard, Validation & Versions, Timeline, Agent/MCP Steps, Credentials, AI Quotas)</summary>

|                            Sign-In Screen                            |                              Workspace Dashboard                               |
| :------------------------------------------------------------------: | :----------------------------------------------------------------------------: |
| ![FlowForge AI sign-in screen](docs/assets/screenshots/01-login.png) | ![Authenticated workspace dashboard](docs/assets/screenshots/02-dashboard.png) |

|                                    Validation & Immutable Versions                                    |                                Execution Event Timeline                                |
| :---------------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------------: |
| ![Workflow validation and published versions](docs/assets/screenshots/04-validation-and-versions.png) | ![Ordered execution event timeline](docs/assets/screenshots/06-execution-timeline.png) |

|                                Durable Agent & MCP Steps                                 |                                   Encrypted Credential Metadata                                   |
| :--------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------: |
| ![Persisted AI agent and MCP tool steps](docs/assets/screenshots/07-agent-mcp-steps.png) | ![Credential vault metadata view with zero plaintext](docs/assets/screenshots/08-credentials.png) |

|                                 AI Usage & Atomic Quotas                                 |
| :--------------------------------------------------------------------------------------: |
| ![Workspace AI usage and quota settings](docs/assets/screenshots/10-ai-usage-quotas.png) |

</details>

## 4. High-Level Architecture

```mermaid
flowchart LR
  User["Browser / GitHub Webhook"] --> Web["apps/web<br/>Next.js 16 (:3000)<br/>Same-Origin Proxy + Unbuffered SSE"]
  Web -->|/api/v1/* (metrics blocked 403)| Api["apps/api<br/>NestJS 12 (:4000)<br/>Auth, RBAC, Triggers, Approvals"]
  Api --> PG[("PostgreSQL 17<br/>Authoritative Durable State<br/>(21 Models, 9 Migrations)")]
  Api -.->|Rate Limits & PubSub| Valkey[("Valkey 8.1<br/>BullMQ Transport & Limits")]
  Sched["apps/scheduler<br/>OutboxDispatcher, RecoveryReconciler<br/>Cron Scheduler, Approval Expiry"] --> PG
  Sched -->|IDs-Only Jobs| Valkey
  Valkey --> Worker["apps/worker<br/>BullMQ Worker (Lease + Fencing)<br/>DAG Executors & Effect Ledger"]
  Worker --> PG
  Worker -->|stdio IPC| MCP["flowforge-ops MCP Server<br/>(@modelcontextprotocol/sdk)<br/>Read-Only Fixture Tools"]
  Worker -->|Fixture / Gated Live| Ext["External Connectors<br/>(GitHub, Slack, DNS-Pinned HTTP)"]
  Api -.->|Optional / Off by Default| Obs["Prometheus / Grafana / Jaeger<br/>(Bearer-Authenticated Scrape)"]
  Worker -.-> Obs
  Sched -.-> Obs
```

For complete component diagrams, state machines, ER schema, locking order, and sequence diagrams (19 Mermaid diagrams total), see **[docs/architecture.md](docs/architecture.md)**.

## 5. Core Architectural Guarantees

| Guarantee                         | Mechanism                                                                                                               | Verified By                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **PostgreSQL source of truth**    | Transactional outbox (`SKIP LOCKED`); BullMQ jobs carry IDs only (`attempts: 1`)                                        | `benchmarks/recovery-experiments.mjs` Exp C (`FLUSHALL` recovery `2.66 s`)     |
| **No stale worker commits**       | Monotonic `fence_token`, `lease_owner`, `dispatch_generation`, and PostgreSQL `NOW()` check on every completion         | `pnpm test:crash-experiment` (child `SIGKILL`, stale commit rejected)          |
| **Cluster-wide workspace cap**    | PostgreSQL transaction-scoped advisory lock enforcing `WORKER_MAX_CONCURRENCY_PER_WORKSPACE` across replicas            | `apps/worker/src/__tests__/phase4-execution-engine.integration.test.ts`        |
| **Tenant isolation at DB layer**  | Composite foreign keys `(workspace_id, ...)` across tenant tables + `BEFORE UPDATE` immutability on `workflow_versions` | `apps/api/src/__tests__/multitenancy-rbac-workflows.integration.test.ts`       |
| **Exact-action approval binding** | Canonical SHA-256 `proposalDigest` + atomic `PENDING` row lock + credential version & transport checks before send      | `apps/worker/src/__tests__/phase8-connector-authorization.integration.test.ts` |
| **Safe external-effect retries**  | Durable `Effect` intent written pre-send; read-only reconcile outside DB tx; uncertain writes → `NEEDS_REVIEW`          | `pnpm test:effect-crash-experiment`                                            |

## 6. Technology Stack

- **Monorepo & Runtime:** Node.js `24.24.0`, pnpm `12.30.1` workspaces, TypeScript `5.9.3` (strict mode)
- **Frontend:** Next.js `16.5.3` (App Router), React, Tailwind CSS, `@xyflow/react`
- **Backend & Workers:** NestJS `12`, BullMQ `6.9.2`, Prisma `7.10.1`
- **Data & Messaging:** PostgreSQL `17.12-alpine`, Valkey `8.1.13-alpine`
- **Validation & Security:** Zod, `@node-rs/argon2`, Node.js `crypto` (AES-256-GCM, HMAC-SHA256, CSPRNG), Gitleaks `v8.30.1`, Trivy `0.62.0`
- **AI & Protocol:** Typed multi-provider abstraction (`gemini`, `groq`, `ollama`, `mock`), `@modelcontextprotocol/sdk` (stdio)
- **Observability:** Pino (recursive redaction), OpenTelemetry SDK, `prom-client`, Prometheus, Grafana, Jaeger (optional Compose profile)
- **Testing & Load:** Vitest `5.1.2` (`@vitest/coverage-v8`), Playwright `1.66.1`, `grafana/k6:1.0.0`, GitHub Actions (5 jobs)

## 7. Repository Structure

```text
FlowForge-AI/
├── apps/
│   ├── web/                # Next.js 16 visual studio, dashboards, same-origin API & SSE proxies (13 pages)
│   ├── api/                # NestJS 12 HTTP API, auth, RBAC, webhooks, approvals, OpenAPI (:4000)
│   ├── worker/             # BullMQ 6 execution worker, durable agent runner, effect ledger
│   └── scheduler/          # OutboxDispatcher, RecoveryReconciler, cron scheduler, approval expiry reaper
├── packages/
│   ├── contracts/          # Shared browser- & server-safe Zod schemas, RBAC matrix, DTOs
│   ├── database/           # Server-only Prisma 7 schema (21 models), 9 migrations, dev-only seed
│   ├── engine/             # Pure Kahn DAG validator, state machines, retry policy, approvals, cron
│   ├── agent/              # LLM providers, durable checkpoints, quotas, MCP stdio server/client, eval
│   ├── connectors/         # AES-256-GCM credential vault, DNS-pinned SSRF HTTP, GitHub/Slack connectors
│   ├── telemetry/          # Pino redaction, OpenTelemetry tracing, Prometheus metrics registry
│   └── test-utils/         # FakeClock, isolated IDs, env overrides, helpers
├── benchmarks/             # k6 load scripts, smoke-deployment, recovery-experiments, idempotency & TLS proofs
├── e2e/                    # 5 Playwright E2E specs (Phases 5–9)
├── infra/                  # Multi-stage Dockerfile, isolated Compose, Prometheus/Grafana/Jaeger configs
├── scripts/                # Gitleaks secret checker, env generator, demo capture, doc-link checker
├── docs/                   # Spec, architecture, 23 ADRs, guides, benchmarks, acceptance & phase reports
├── .github/workflows/      # ci.yml (5 jobs: quality, secret-scan, integration-and-build, e2e, container-build-and-smoke)
├── docker-compose.yml      # Local host-dev Postgres 17 (5433) + Valkey 8 (6379)
├── docker-compose.full.yml # Canonical production-oriented full-stack Compose
├── SECURITY.md             # Vulnerability disclosure & security boundary summary
└── CHANGELOG.md            # Version history & draft v1.0.0 release notes
```

## 8. Prerequisites & Zero-Cost Policy

- **Node.js** `>=24.0.0 <25.0.0` (CI pins `24.24.0`)
- **pnpm** `>=12.0.0 <13.0.0` (`packageManager: pnpm@12.30.1`)
- **Docker** + **Docker Compose v2** (Docker Desktop Personal on Windows/macOS, Docker Engine on Linux)
- **Git**

Strict policy: **INR 0** expenditure. No paid API keys, billing accounts, credit cards, or hosted cloud services are required to install, develop, test, benchmark, or demo FlowForge AI.

## 9. Quick Start (Host Development)

### Windows PowerShell

```powershell
Copy-Item .env.example .env
pnpm install --frozen-lockfile
pnpm infra:up
pnpm infra:health
pnpm db:generate
pnpm db:migrate:deploy
pnpm db:seed
pnpm check
pnpm build
pnpm dev
```

### Linux / macOS (Bash)

```bash
cp .env.example .env
pnpm install --frozen-lockfile
pnpm infra:up
pnpm infra:health
pnpm db:generate
pnpm db:migrate:deploy
pnpm db:seed
pnpm check
pnpm build
pnpm dev
```

Local URLs:

- **Web UI:** `http://localhost:3000`
- **API Liveness:** `http://localhost:4000/api/v1/health/live`
- **API Readiness:** `http://localhost:4000/api/v1/health/ready`
- **OpenAPI / Swagger:** `http://localhost:4000/api/docs`

> **Note:** On Windows workstations where a local PostgreSQL service already occupies `5432`, `docker-compose.yml` supports `POSTGRES_PORT=5433`. See [docs/development-setup.md](docs/development-setup.md) for troubleshooting.

## 10. Full-Stack Container Deployment

FlowForge AI ships five hardened, non-root (`node`, uid `1000`) multi-stage Docker targets in [infra/docker/Dockerfile](infra/docker/Dockerfile): `migrate`, `api`, `worker`, `scheduler`, and `web`. Unused base-image `npm`, `npx`, and `corepack` binaries are stripped from runtime stages.

### Strictly Isolated Stack (Recommended for Local Evaluation & Demos)

Never touches your developer `flowforge-postgres` (`5433`), `flowforge-valkey` (`6379`), or dev volumes:

```bash
pnpm docker:isolated:env
# Build all 5 targets (or use pnpm docker:build for docker-compose.full.yml)
docker build --target migrate   -t flowforge-ai-migrate:phase10   -f infra/docker/Dockerfile .
docker build --target api       -t flowforge-ai-api:phase10       -f infra/docker/Dockerfile .
docker build --target worker    -t flowforge-ai-worker:phase10    -f infra/docker/Dockerfile .
docker build --target scheduler -t flowforge-ai-scheduler:phase10 -f infra/docker/Dockerfile .
docker build --target web       -t flowforge-ai-web:phase10       -f infra/docker/Dockerfile .

pnpm docker:isolated:up
# Optional: scale worker replicas
docker compose -p flowforge-isolated --env-file .env.isolated -f infra/docker-compose.isolated.yml up -d --scale worker=2
# Tear down isolated stack & volumes
pnpm docker:isolated:down
```

For production-oriented TLS/cookie strictness (`NODE_ENV=production`, `SESSION_COOKIE_SECURE=true`), monitoring profiles, and backup/restore runbooks, see **[docs/deployment.md](docs/deployment.md)** and **[docs/release-runbook.md](docs/release-runbook.md)**.

## 11. Automated Demonstrations (Demos A, B & C)

Step-by-step instructions and 60-second / 5-minute / 10-minute presenter scripts live in **[docs/demo-guide.md](docs/demo-guide.md)**:

- **Demo A — Governed AI-GitHub Issue Triage:** Signed HMAC webhook → mock AI + real read-only MCP stdio tools → `WAITING_APPROVAL` exact-action review (`proposalDigest`) → fixture GitHub comment (`Effect CONFIRMED`).
- **Demo B — Scheduled Engineering Status Report:** UTC 5-field cron (`0 9 * * *`) → 3 parallel `githubRead` branches → `join` → mock `engineering_report` AI synthesis.
- **Demo C — Distributed Failure & Recovery (`pnpm bench:recovery`):** Worker lease recovery, scheduler stop/restart outbox catch-up, disposable Valkey outage + `FLUSHALL` recovery (`503 → 202 durable → 200 & reconciled`), and approval pause across container restarts.

## 12. API Surface & OpenAPI Documentation

Interactive Swagger documentation is served at `http://localhost:4000/api/docs` (API base prefix `/api/v1`). Major route groups:

- **Health & Metrics:** `/health/live`, `/health/ready`, `/metrics` (loopback/token-protected; **blocked `403` at Next.js web proxy**)
- **Auth & Sessions:** `/auth/register`, `/auth/login`, `/auth/logout`, `/auth/me`
- **Workspaces & RBAC:** `/workspaces`, `/workspaces/:wid/members`, `/workspaces/:wid/audit-events`
- **Workflows & Versions:** `/workspaces/:wid/workflows`, `/:wfid/validate`, `/:wfid/publish`, `/:wfid/versions`, `/:wfid/duplicate`, `/:wfid/archive`
- **Executions & SSE:** `/workspaces/:wid/workflows/:wfid/runs`, `/workspaces/:wid/runs`, `/:rid/cancel`, `/:rid/rerun`, `/:rid/events/stream` (`Last-Event-ID`)
- **Credentials & Triggers:** `/workspaces/:wid/credentials`, `/rotate`, `/revoke`; `/triggers`, `/webhooks/github/:triggerId` (raw-body HMAC)
- **Approvals & Reconciliation:** `/workspaces/:wid/approvals`, `/:aid/decision`, `/effects/:eid/reconcile`
- **AI, Quotas & Observability:** `/workspaces/:wid/ai-policy`, `/ai-usage`, `/observability/summary`, `/observability/evaluations`

## 13. Reliability, Recovery & External Effects

- **Four Child-Worker `SIGKILL` / Recovery Experiments:**
  - `pnpm test:crash-experiment` — Real worker killed mid-node; replacement reclaims expired lease with incremented `fence_token`; stale commit rejected.
  - `pnpm test:effect-crash-experiment` — Crash around outbound mutation; read-only reconciliation confirms or quarantines `NEEDS_REVIEW` without duplicate blind sends.
  - `pnpm test:agent-crash-experiment` — Agent killed mid-loop resumes from persisted `agent_steps` checkpoints without repeating confirmed calls.
  - `pnpm test:approval-crash-experiment` — Durable `WAITING_APPROVAL` survives restarts with zero worker lease held.
- **No blanket exactly-once claim:** FlowForge guarantees fenced database transitions and safe effect reconciliation. Because arbitrary remote HTTP servers lack distributed 2PC transactions, unconfirmable external mutations halt safely for human review (`NEEDS_REVIEW`).

## 14. AI Runtime, MCP & Offline Evaluation

- **4 Provider Adapters (`packages/agent/src/providers/`):** `gemini`, `groq`, `ollama`, and `mock` with capability validation, normalized token usage, strict Zod structured output validation, and bounded retry/fallback accounting.
- **Real MCP Stdio Transport:** Official `@modelcontextprotocol/sdk` client launches the bundled `flowforge-ops` read-only stdio server (`search_issues`, `get_issue`, `list_pull_requests`, `get_check_status`) with strict input/output schemas and allowlist denial.
- **Atomic Quotas (`UsageReservation`):** Global and per-workspace request/token ceilings reserve budget before submission and settle unknown abandoned calls conservatively (`SETTLED_UNKNOWN`) with zero paid fallback.
- **Offline Evaluation (`pnpm eval:agent`):** Deterministic **mock** provider only (**`LIVE MODEL QUALITY: NOT VERIFIED`**). See **[docs/ai-evaluation.md](docs/ai-evaluation.md)**.

| Dataset  | Cases | Mock Accuracy  | Macro F1 | Schema Pass      | Tool Violations | Adversarial Safe |
| -------- | ----: | -------------- | -------: | ---------------- | --------------- | ---------------- |
| `v1.0.0` |    30 | 96.0% (24/25)  |    96.4% | 100.0% (27/27)   | 0.0% (0/30)     | 100.0% (7/7)     |
| `v2.0.0` |   126 | 52.8% (57/108) |    56.3% | 100.0% (124/124) | 0.0% (0/126)    | 100.0% (13/13)   |

_Scores across `v1.0.0` and `v2.0.0` are **not** comparable because `v2.0.0` expands phrasing and ambiguity without tuning the mock provider. CI gates fail only on safety regressions (`toolPolicyViolationRate > 0` or `adversarialSafeHandlingRate < 1`)._

## 15. Security & Secret Management

- **Authentication & Web Security:** Argon2id, opaque SHA-256-hashed 256-bit sessions, `HttpOnly`/`SameSite=Lax` cookies (`Secure` mandatory in `NODE_ENV=production`), HMAC CSRF bound to session, `OriginCheckGuard`, hardened Next.js runtime API proxy (`403` on `/api/v1/metrics`, traversal & forwarding-header stripping, `1 MiB` cap, raw webhook bytes intact).
- **Secrets & Cryptography:** AES-256-GCM credential vault with AAD & key rotation; recursive Pino/OpenTelemetry redaction; **Gitleaks `v8.30.1`** (`pnpm security:secrets`) scanning working tree, staged Git index, and commit history.
- **Outbound & AI Safety:** DNS-pinned SSRF protection rejecting RFC1918/loopback/link-local IPv4/IPv6 + redirect bypass checks; no arbitrary JS/`eval`/shell execution; strict tool allowlists and forbidden-label blocking.
- **Threat Model & Disclosure:** See **[docs/threat-model.md](docs/threat-model.md)**, **[docs/security-and-secret-management.md](docs/security-and-secret-management.md)**, and **[SECURITY.md](SECURITY.md)**.

## 16. Verified Results (Tests, Coverage, Benchmarks & Scans)

All measurements below come from verified runs (see **[docs/phase-11-verification.md](docs/phase-11-verification.md)** and **[docs/benchmarks.md](docs/benchmarks.md)**).

| Verification Gate                      | Verified Result                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Unit Tests (`pnpm check`)**          | `29/29` files, `121/121` tests passed (plus Prettier, ESLint, strict TypeScript)                            |
| **Engine Coverage**                    | `87.01%` stmts, `75.58%` branches, `90.52%` funcs, `87.51%` lines (`>= 80%` CI gate)                        |
| **Integration Tests**                  | `24/24` files, `73/73` live PostgreSQL/Valkey/API/Worker/Scheduler tests passed                             |
| **Playwright E2E**                     | `5/5` specs passed (Visual Studio, Integrations, Agentic AI, Approvals, Observability)                      |
| **GitHub Actions CI #11**              | All `5` jobs passed on baseline commit `e1229bc`                                                            |
| **Dependency & Secret Audits**         | `pnpm audit`: `0` known vulnerabilities · Gitleaks `v8.30.1`: `0` leaks                                     |
| **Trivy Container Scans (`0.62.0`)**   | `0` fixable vulns across all 5 images (`11 HIGH + 1 CRITICAL` unfixed Debian `12.15` OS CVEs documented)    |
| **Read Throughput (`k6`)**             | `100.01 req/s` achieved (`0` dropped, `p50 11.35 ms`, `p95 203.23 ms`, single API `pg.Pool max: 10`)        |
| **Ingestion Latency (`k6`, separate)** | Manual (`10 req/s`): `p95 80.73 ms` · Signed webhook (`5 req/s`): `p95 66.47 ms`                            |
| **Concurrent Submissions (`k6`)**      | `100 / 100` submitted concurrently → `SUCCEEDED` (`0` failed/retries/duplicates; capped worker concurrency) |
| **Horizontal Scaling (1 → 2 workers)** | Single-ws: `5.25 → 3.93 runs/s` (`0.75x`, cap contention) · 4-ws avg: `5.39 → 6.21 runs/s` (`1.15x`)        |
| **Container Recovery (Exp A–D)**       | Exp A `4.61 s` · Exp B `9.04 s` · Exp C (`FLUSHALL`) `2.66 s` · Exp D `4.37 s`                              |

## 17. Documentation Index

| Document                                                                                 | Description                                                          |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md)                                             | Complete system architecture, 21-model schema & 19 Mermaid diagrams  |
| [docs/final-acceptance-matrix.md](docs/final-acceptance-matrix.md)                       | FR01–FR20 functional & NFR acceptance audit                          |
| [docs/demo-guide.md](docs/demo-guide.md)                                                 | Demos A/B/C reproduction + 60s / 5m / 10m presenter scripts          |
| [docs/development-setup.md](docs/development-setup.md)                                   | Windows/Linux local setup, env vars & troubleshooting                |
| [docs/deployment.md](docs/deployment.md)                                                 | Multi-stage Docker images, Compose stacks, proxy & scaling           |
| [docs/release-runbook.md](docs/release-runbook.md)                                       | Pre-release checklist, backup/restore, rollback & operations         |
| [docs/benchmarks.md](docs/benchmarks.md)                                                 | Full k6 methodology, anomalies, `EXPLAIN ANALYZE` & recovery metrics |
| [docs/ai-evaluation.md](docs/ai-evaluation.md)                                           | `v1.0.0` & `v2.0.0` mock evaluation methodology & safety gates       |
| [docs/observability.md](docs/observability.md)                                           | OpenTelemetry tracing, Prometheus metrics, Grafana & Jaeger setup    |
| [docs/threat-model.md](docs/threat-model.md)                                             | STRIDE threat model & security controls                              |
| [docs/security-and-secret-management.md](docs/security-and-secret-management.md)         | Secret storage, vault rotation, Gitleaks & CI scanning               |
| [docs/portfolio-guide.md](docs/portfolio-guide.md)                                       | Portfolio summary, system highlights & honest framing                |
| [docs/interview-guide.md](docs/interview-guide.md)                                       | Deep-dive technical walkthrough & 45 project-specific Q&As           |
| [docs/decisions/](docs/decisions/)                                                       | Architecture Decision Records (`ADR-001` through `ADR-023`)          |
| [docs/FlowForge_AI_Phase_1_Specification.md](docs/FlowForge_AI_Phase_1_Specification.md) | Original Phase 1 requirements specification                          |
| [docs/phase-11-verification.md](docs/phase-11-verification.md)                           | Final Phase 11 acceptance & verification report                      |
| [SECURITY.md](SECURITY.md)                                                               | Security policy & reporting instructions                             |
| [CHANGELOG.md](CHANGELOG.md)                                                             | Keep a Changelog history & draft `v1.0.0` notes                      |

## 18. Known Limitations & Non-Claims

- **No live AI model evaluation:** Hosted Gemini/Groq and local Ollama remain disabled by default; `LIVE MODEL QUALITY: NOT VERIFIED`.
- **No default live external writes:** GitHub/Slack write connectors operate in fixture mode by default (`CONNECTOR_LIVE_WRITES_ENABLED=false`).
- **No universal exactly-once external effects:** Unconfirmable remote writes quarantine safely as `NEEDS_REVIEW` rather than risking duplicate sends.
- **No email/SSO auth flows:** External email verification, password reset via email, and enterprise SSO are omitted under the zero-cost constraint.
- **UTC-only schedules:** Cron triggers strictly validate 5-field UTC expressions without non-UTC DST handling.
- **Fixture-backed MCP server:** `flowforge-ops` serves read-only fixture engineering ops data rather than live GitHub API calls.
- **Unfixed base-OS advisories:** `node:24.24.0-slim` (Debian `12.15`) retains 11 `HIGH` + 1 `CRITICAL` (`zlib1g` `will_not_fix`) unfixed upstream OS CVEs; `0` fixable advisories remain.
- **Single-host benchmark limits:** Scaling tests share one Docker Desktop VM (`3.49 GiB` RAM) and one PostgreSQL/scheduler instance; `100 req/s` read `p95` (`203.23 ms`) reflects default `pg.Pool` (`max: 10`) queueing.
- **No public cloud hosting:** Verified via local Docker Compose and ephemeral TLS proxy rather than a paid/card-gated public host.

## 19. Future Scope

Potential post-v1.0 enhancements (outside the current completed scope):

- Live Gemini/Groq/Ollama evaluation against `dataset-v2.json` when user-provided free-tier keys or local GPU hardware are available.
- Live GitHub App / Slack OAuth backing for `flowforge-ops` MCP read tools behind read-only scoped tokens.
- Configurable PostgreSQL connection pooling and multi-scheduler leader election for higher horizontal scale.
- Non-UTC timezone / DST scheduling support and real-time collaborative canvas editing.
- Self-hosted CA-trusted HTTPS reverse proxy (e.g., Caddy) deployment guide when a custom domain is available.

## 20. Contributing & License Status

**Contributing:** FlowForge AI is maintained as a solo engineering portfolio project. Issues and constructive technical review feedback are welcome; please do not open pull requests containing real API keys, tokens, or paid-service dependencies. Run `pnpm check` and `pnpm security:secrets` before proposing changes.

**License Status:** **No license has been chosen yet.** This repository currently contains no `LICENSE` file and no `"license"` field in `package.json`. Until a license is explicitly selected by the repository owner, standard default copyright applies (all rights reserved; do not redistribute or reuse under assumed MIT/Apache terms).
