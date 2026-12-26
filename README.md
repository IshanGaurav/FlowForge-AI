# FlowForge AI

An original, self-hostable engineering-operations **Agentic Workflow and Execution Platform** built as a production-oriented software engineering portfolio project.

> **Current Phase:** **Phase 6 — Secure External Integrations, Credential Vault, Webhooks, Schedules & External Effect Reconciliation.**
> Implemented: AES-256-GCM versioned credential vault (`OWNER`-only `credentials:manage`, fresh 96-bit nonces, 128-bit auth tag, AAD binding, write-only UI `/credentials`, rotation, revocation, safe `/references` dropdown in Visual Studio); GitHub (`getIssue`, `listIssues`, `listPullRequests`, `getChecks`, fixture-mode `addComment`/`addLabels`), Slack (`slackNotify` with mention neutralization), and SSRF-protected HTTP (`httpRequest` with `ipaddr.js`, DNS pinning, TLS SNI, redirect/size/host/port controls) connectors under `packages/connectors`; cluster-wide atomic Valkey quotas (fail-closed); 3-phase durable External Effect Ledger (`INTENT_RECORDED`, `IN_FLIGHT`, `CONFIRMED`, `DEFINITELY_FAILED`, `NEEDS_REVIEW`) with real child-worker crash reconciliation; signed GitHub webhook ingestion (`POST /api/v1/webhooks/github/:connectionId`, raw-body HMAC-SHA256, dedupe + digest conflict `409`); durable UTC cron schedule triggers (`cron-parser@5.10.7`, `FOR UPDATE SKIP LOCKED`, bounded catch-up); and starter workflow templates.
> Real **live external writes** remain strictly gated (`422 LIVE_WRITE_APPROVAL_REQUIRED`) until Phase 8 exact-action human approval workflows. AI agents, MCP integration, and human approvals are **planned for Phase 7–8**.
> External email verification, password recovery via email, and enterprise SSO are **not** implemented (strict zero-cost policy).

## Zero-Cost Policy

- Maximum project expenditure: **INR 0**.
- Uses exclusively free, open-source, self-hostable software and Docker images.
- No paid APIs, mandatory billing accounts, or hosted databases required.

## Repository Structure

```text
FlowForge-AI/
├── apps/
│   ├── web/            # Next.js 16 App Router developer workbench shell (port 3000)
│   ├── api/            # NestJS 12 HTTP API, Swagger, health probes (port 4000)
│   ├── worker/         # BullMQ 6 worker process & Valkey smoke-test runner
│   └── scheduler/      # Independent scheduler process lifecycle foundation
├── packages/
│   ├── contracts/      # Shared browser- & server-safe Zod schemas & env validation
│   ├── database/       # Server-only Prisma 7 + PostgreSQL 17 schema, migrations, seed
│   ├── telemetry/      # Server-only Pino logger with redaction & error sanitization
│   ├── engine/         # Pure DAG validator, state machines, retry policy, runtime resolver & executors
│   ├── agent/          # Conceptual AI agent/MCP interfaces (planned later phase)
│   ├── connectors/     # Conceptual connector/effect interfaces (planned later phase)
│   └── test-utils/     # FakeClock, isolated IDs, env overrides, .env loader
├── infra/              # Docker Compose notes & containerization roadmap
├── docs/               # Phase 1 spec, architecture, setup guide, ADRs, verification
├── .github/workflows/  # Free-tier GitHub Actions CI pipeline
├── docker-compose.yml  # Local PostgreSQL 17 + Valkey 8 services
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

## Prerequisites

- **Node.js** `24.x` (pinned in CI to `24.24.0`)
- **pnpm** `12.x` (`packageManager: pnpm@12.30.1`)
- **Docker** with **Docker Compose** (Docker Desktop Personal on Windows/macOS, or Docker Engine on Linux)
- **Git**

## Quick Start

```bash
# 1. Copy local development env (contains dev-only values; never commit .env)
cp .env.example .env

# 2. Install dependencies
pnpm install

# 3. Start PostgreSQL and Valkey
pnpm infra:up
pnpm infra:health

# 4. Generate Prisma Client, apply initial migration, and seed dev records
pnpm db:generate
pnpm db:migrate:deploy
pnpm db:seed

# 5. Run code quality & unit tests
pnpm check

# 6. Run live integration tests & queue smoke test
pnpm test:integration
pnpm queue:smoke

# 7. Build and start all apps (api:4000, web:3000, worker, scheduler)
pnpm build
pnpm dev
```

Visit:

- Web dashboard shell: `http://localhost:3000`
- API liveness: `http://localhost:4000/api/v1/health/live`
- API readiness: `http://localhost:4000/api/v1/health/ready`
- OpenAPI / Swagger docs: `http://localhost:4000/api/docs`

## Root Commands

| Command                             | Purpose                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------ |
| `pnpm dev`                          | Start `api`, `web`, `worker`, and `scheduler` in watch mode              |
| `pnpm build`                        | Build all packages then all applications                                 |
| `pnpm build:packages`               | Build workspace packages only                                            |
| `pnpm build:apps`                   | Build workspace applications only                                        |
| `pnpm lint`                         | Run ESLint across the monorepo (includes web/server import boundaries)   |
| `pnpm typecheck`                    | Run `tsc --noEmit` across all workspaces                                 |
| `pnpm format`                       | Format repository files with Prettier                                    |
| `pnpm format:check`                 | Verify Prettier formatting                                               |
| `pnpm test`                         | Run unit tests (no Docker required)                                      |
| `pnpm test:integration`             | Run live PostgreSQL, Valkey, API, Worker, and Scheduler tests            |
| `pnpm test:e2e`                     | Run Playwright E2E suite (Visual Studio & Live SSE) against live stack   |
| `pnpm test:crash-experiment`        | Run reproducible real child-worker SIGKILL & lease recovery experiment   |
| `pnpm test:effect-crash-experiment` | Run external-effect crash & read-only reconciliation experiments (A/B)   |
| `pnpm check`                        | Run `format:check`, `lint`, `typecheck`, and `test`                      |
| `pnpm infra:up`                     | Start local PostgreSQL and Valkey via Docker Compose                     |
| `pnpm infra:down`                   | Stop local Docker Compose services                                       |
| `pnpm infra:status`                 | Show container status                                                    |
| `pnpm infra:logs`                   | Inspect recent container logs                                            |
| `pnpm infra:health`                 | Show container table with health state                                   |
| `pnpm db:generate`                  | Generate Prisma Client                                                   |
| `pnpm db:migrate`                   | Create/apply Prisma migrations in development                            |
| `pnpm db:migrate:deploy`            | Apply committed migrations (CI / fresh environments)                     |
| `pnpm db:migrate:status`            | Verify Prisma migration status against the configured database           |
| `pnpm db:seed`                      | Run idempotent dev-only seed (fails closed outside `development`/`test`) |
| `pnpm queue:smoke`                  | Execute real BullMQ ↔ Valkey enqueue/consume smoke test                  |

## Documentation

- [Phase 1 Specification](docs/FlowForge_AI_Phase_1_Specification.md)
- [Architecture Overview](docs/architecture.md)
- [Development Setup Guide](docs/development-setup.md)
- [Infrastructure Guide](infra/README.md)
- [Phase 2 Verification Report](docs/phase-2-verification.md)
- [Phase 3 Verification Report](docs/phase-3-verification.md)
- [Phase 4 Verification Report](docs/phase-4-verification.md)
- [Phase 5 Verification Report](docs/phase-5-verification.md)
- [ADR-008: Visual Editor, Layout Separation & SSE](docs/decisions/ADR-008-visual-workflow-editor-layout-and-sse.md)
- [Phase 4 Verification Report](docs/phase-4-verification.md)
- [Architectural Decision Records](docs/decisions/)

## Known Limitations (Phase 4)

- External email verification, password recovery via email, and enterprise SSO are **not** implemented (strict zero-cost policy).
- Only deterministic core nodes (`manualTrigger`, `transform`, `condition`, `join`, `output`) are executable in Phase 4. External connector, webhook/schedule trigger, AI agent, and human approval nodes are explicitly rejected at run creation with HTTP `422`.
- Fencing tokens protect durable PostgreSQL state transitions against stale workers; universal **exactly-once external side effects** are **not** claimed. External write connectors require an effect ledger in future phases.
- React Flow visual canvas, SSE live streaming (polling is used in Phase 4 UI), AI agent runtime, MCP integration, and human approvals are **not** implemented yet.
