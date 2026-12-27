# Development Setup Guide

This guide covers local setup on **Windows (primary)** and **Linux** using only free, open-source tooling.

## 1. Prerequisites

- Node.js `24.24.0` (or `24.x`)
- pnpm `12.30.1` (or `12.x`)
- Git `2.40+`
- Docker Desktop Personal (Windows/macOS) or Docker Engine + Compose v2 (Linux)

## 2. Environment Configuration

Copy `.env.example` to `.env` in the repository root:

- **PowerShell (Windows):**
  ```powershell
  Copy-Item .env.example .env
  ```
- **Bash (Linux/WSL):**
  ```bash
  cp .env.example .env
  ```

All defaults in `.env.example` are **development-only local credentials** targeting `127.0.0.1`. Never commit `.env` or add real/paid API keys.

> **Port Conflict Note:** If an unrelated local PostgreSQL service already occupies host port `5432`, set `POSTGRES_PORT=5433` and update `DATABASE_URL` to use port `5433` in your local `.env`. On this development workstation, FlowForge AI's Docker PostgreSQL is mapped to `127.0.0.1:5433` to leave the existing host listener on `5432` untouched.

## 3. Install Dependencies

```bash
pnpm install
```

On Windows with pnpm 12, `pnpm-workspace.yaml` restricts built dependencies via `allowBuilds` to `@prisma/client`, `@prisma/engines`, `esbuild`, and `prisma`, while explicitly denying `@scarf/scarf` and `msgpackr-extract`.

## 4. Start Local Infrastructure (Docker Compose)

```bash
pnpm infra:up
pnpm infra:health
```

Verify both `flowforge-postgres` (`postgres:17.12-alpine`) and `flowforge-valkey` (`valkey/valkey:8.1.13-alpine`) report `(healthy)`.

Useful infrastructure commands:

- `pnpm infra:status` — check running containers
- `pnpm infra:logs` — inspect recent PostgreSQL and Valkey logs
- `pnpm infra:down` — stop services (persistent named volumes are preserved)

## 5. Database Setup (Prisma + PostgreSQL)

```bash
pnpm db:generate
pnpm db:migrate:status
pnpm db:migrate:deploy
pnpm db:seed
```

`pnpm db:seed` requires `NODE_ENV=development` or `NODE_ENV=test` (fails closed otherwise) and seeds a locked non-authenticable sentinel account.

To create a new migration in future phases:

```bash
pnpm db:migrate
```

## 6. Verification Commands

```bash
# Non-destructive code quality and unit tests (no Docker needed)
pnpm check

# Individual checks
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test

# Phase 7 agentic AI verification
pnpm eval:agent
pnpm test:agent-crash-experiment

# Live integration tests (requires healthy PostgreSQL and Valkey)
pnpm test:integration
pnpm queue:smoke

# Reproducible Playwright E2E tests (requires running web, api, worker, scheduler stack)
pnpm exec playwright install chromium   # one-time on fresh hosts
pnpm test:e2e

# Real external-effect crash & reconciliation experiments (Experiments A & B)
pnpm test:effect-crash-experiment

# Production build of all packages and apps
pnpm build
```

> **Credential Vault Key:** Copy `.env.example` to `.env` and populate `CREDENTIAL_ENCRYPTION_KEYS` with a base64-encoded 32-byte key (e.g., `v1:<base64>`). Never commit `.env` or print generated keys. CI generates a disposable encryption key per run using `openssl rand -base64 32`.

## 6b. Containerized Deployment & Local Benchmarking (Phase 10)

For running the entire 4-app platform inside Docker without touching host-based dev volumes (`flowforge-postgres` / `flowforge-valkey`):

```bash
pnpm docker:isolated:env
pnpm docker:build
pnpm docker:isolated:up
node benchmarks/smoke-deployment.mjs
pnpm bench:run
pnpm bench:recovery
pnpm docker:isolated:down
```

See [Deployment Guide](deployment.md), [Benchmarks Report](benchmarks.md), and [benchmarks/README.md](../benchmarks/README.md).

## 7. Running Locally & Manual Browser Verification

Start all four processes in watch mode:

```bash
pnpm dev
```

Or run them individually in separate terminals:

```bash
pnpm --filter @flowforge/api dev
pnpm --filter @flowforge/web dev
pnpm --filter @flowforge/worker dev
pnpm --filter @flowforge/scheduler dev
```

### Manual Frontend Checklist

1. Open `http://localhost:3000` in your browser.
2. Confirm the **System Dashboard** shows:
   - API Liveness: **Operational** (`200`, `/health/live`)
   - API Readiness: **Ready** (`200`, `/health/ready`)
   - PostgreSQL: **Connected** with real latency in ms
   - Valkey Queue: **Connected** with real latency in ms
3. Click **Re-check status** and confirm the correlation ID updates.
4. Click **OpenAPI Docs** in the header and confirm Swagger loads at `http://localhost:4000/api/docs`.
5. Resize the browser to mobile width and verify the sidebar collapses cleanly behind the menu button.
6. Click planned navigation items (e.g., `Workflows`, `Executions`) and confirm honest "Planned" cards appear with no fake metrics.
7. Optionally stop Valkey (`docker compose stop valkey`), click **Re-check status**, confirm **API Degraded** + **Valkey Disconnected** (`503`), then run `docker compose start valkey` and re-check.

## Phase 8 Local Demonstration (Governed Exact-Action Approvals, INR 0)

1. Keep `CONNECTOR_LIVE_WRITES_ENABLED=false`, `AI_HOSTED_PROVIDERS_ENABLED=false`, and `OLLAMA_ENABLED=false` in `.env`.
2. Start PostgreSQL + Valkey (`pnpm infra:up`), migrate (`pnpm db:migrate:deploy`), and run `pnpm dev`.
3. Create **Fixture** credentials on `/credentials` (`GITHUB_WEBHOOK_SECRET` and `GITHUB_TOKEN`, both marked **Fixture**).
4. In `/workflows`, create a workflow from the **`Governed AI GitHub Issue Triage (Approval-Gated)`** template, bind the two fixture credential references, and publish.
5. Trigger via signed fixture webhook (or run the automated suite `pnpm test:approval-crash-experiment` and `pnpm test:e2e`).
6. Open `/approvals` as an `OWNER` or `APPROVER` to inspect the exact frozen proposal JSON and SHA-256 digest, then **Approve** or **Reject**.
7. Inspect `/executions/:id` for durable state, linked `effects` ledger (`CONFIRMED`), and `/audit?runId=...` for the append-only governance trail.
8. Run `pnpm security:secrets` before committing to ensure zero real or provider-shaped literals enter tracked files or the staged Git index.

## Phase 9 Optional Local Monitoring & Evaluation (INR 0)

Monitoring is **optional** and disabled by default. Core workflows execute identically with monitoring stopped.

```powershell
# Start optional Jaeger + Prometheus + Grafana (loopback-only)
$env:GRAFANA_ADMIN_PASSWORD = "<strong-local-password>"
docker compose --profile monitoring up -d

# Run critical engine coverage gate (>= 80% statements/lines/functions)
pnpm test:coverage:engine

# Run both v1.0.0 (30 baseline) and v2.0.0 (126 expanded) offline mock evals
pnpm eval:agent
```

Local UIs: Jaeger (`http://127.0.0.1:16686`), Prometheus (`http://127.0.0.1:9090`), Grafana (`http://127.0.0.1:3001`), and workspace-scoped Next.js `/observability` (`http://localhost:3000/observability`). See [observability.md](observability.md) and [ai-evaluation.md](ai-evaluation.md).
