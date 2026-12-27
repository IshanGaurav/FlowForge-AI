# FlowForge AI

An original, self-hostable engineering-operations **Agentic Workflow and Execution Platform** built as a production-oriented software engineering portfolio project.

> **Current Phase:** **Phase 8 — Human-in-the-Loop Approvals, Governance, Exact-Action Authorization, Durable Pause/Resume, Audit Trails & Safe Replay.**
> Implemented (in addition to Phases 2–7.1): PostgreSQL-backed `approvals` table (migration #8) with composite tenant/run/version/credential foreign keys, partial unique index preventing duplicate `PENDING` approvals per target action, CHECK constraints, and `credentials.secret_version` tracking; shared `NormalizedActionProposalSchema` and canonical SHA-256 `proposalDigest` freezing resolved payloads (`github:addComment`, `github:addLabels`, `slack:notify`, mutating `http:*`) before reviewer presentation and blocking secrets rather than silently redacting; executable `humanApproval` nodes releasing worker leases immediately (zero held lease while paused), supporting independent parallel branch progression, `fail_run`/`skip_target` rejection policies, and scheduler DB-time expiry (`reapExpiredApprovals`); `GET/POST /api/v1/workspaces/:wid/approvals` (`OWNER`/`APPROVER` only for decisions, `FOR SHARE` lock against concurrent role revocation, constant-time digest check) and `OWNER`-only append-only `GET /api/v1/workspaces/:wid/audit-events`; 13-point exact-action authorization inside the worker Phase 1 effect transaction plus defense-in-depth connector boundary checks; `/approvals` Approval Inbox, `/audit` Audit Trail viewer, Workflow Studio `humanApproval` binding inspector, Execution Detail governance panel, and `governed-ai-github-issue-triage` template (signed webhook -> mock AI + real MCP stdio -> exact-action approval -> fixture GitHub action).
> Real **live external writes** (`CONNECTOR_LIVE_WRITES_ENABLED=false`), hosted AI providers (`AI_HOSTED_PROVIDERS_ENABLED=false`), and local Ollama (`OLLAMA_ENABLED=false`) remain strictly disabled by default under the **INR 0** policy.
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
│   ├── agent/          # Phase 7 multi-provider LLM, MCP stdio server/client, durable runner, quotas, eval
│   ├── connectors/     # Phase 6 credential vault, SSRF-pinned HTTP, GitHub & Slack connectors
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
