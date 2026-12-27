# FlowForge AI

An original, self-hostable engineering-operations **Agentic Workflow and Execution Platform** built as a production-oriented software engineering portfolio project.

> **Current Phase:** **Phase 10 — Performance Benchmarking, Scalability, Docker Containerization & Deployment.**
> Implemented (in addition to Phases 2–9.1): Multi-stage non-root Docker images (`migrate`, `api`, `worker`, `scheduler`, `web`) pinned to `node:24.24.0-slim` and `pnpm@12.30.1` (`infra/docker/Dockerfile`); runtime same-origin Next.js API proxy (`apps/web/src/app/api/v1/[...path]/route.ts`); explicitly allowlisted container-network Prometheus scraping (`METRICS_ADDITIONAL_TRUSTED_HOSTS`); canonical full-stack Compose (`docker-compose.full.yml`) and strictly isolated benchmark/recovery Compose (`infra/docker-compose.isolated.yml`) leaving host dev (`docker-compose.yml`) untouched; reproducible local `grafana/k6:1.0.0` benchmark suite (`benchmarks/`) and container-level recovery experiments A–D; disposable PostgreSQL backup/restore verification; Trivy container image security scanning; and CI `container-build-and-smoke` validation.
> Real **live external writes** (`CONNECTOR_LIVE_WRITES_ENABLED=false`), hosted AI providers (`AI_HOSTED_PROVIDERS_ENABLED=false`), local Ollama (`OLLAMA_ENABLED=false`), and OpenTelemetry export (`OTEL_ENABLED=false`) remain disabled by default under the **INR 0** policy.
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

| Command                               | Purpose                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------ |
| `pnpm dev`                            | Start `api`, `web`, `worker`, and `scheduler` in watch mode              |
| `pnpm build`                          | Build all packages then all applications                                 |
| `pnpm build:packages`                 | Build workspace packages only                                            |
| `pnpm build:apps`                     | Build workspace applications only                                        |
| `pnpm lint`                           | Run ESLint across the monorepo (includes web/server import boundaries)   |
| `pnpm typecheck`                      | Run `tsc --noEmit` across all workspaces                                 |
| `pnpm format`                         | Format repository files with Prettier                                    |
| `pnpm format:check`                   | Verify Prettier formatting                                               |
| `pnpm test`                           | Run unit tests (no Docker required)                                      |
| `pnpm test:integration`               | Run live PostgreSQL, Valkey, API, Worker, and Scheduler tests            |
| `pnpm test:e2e`                       | Run Playwright E2E suite (Visual Studio & Live SSE) against live stack   |
| `pnpm test:crash-experiment`          | Run reproducible real child-worker SIGKILL & lease recovery experiment   |
| `pnpm test:effect-crash-experiment`   | Run external-effect crash & read-only reconciliation experiments (A/B)   |
| `pnpm test:approval-crash-experiment` | Run human approval pause/resume crash recovery experiment                |
| `pnpm test:coverage:engine`           | Run critical engine coverage gate (`>= 80%` stmts/lines/functions)       |
| `pnpm eval:agent`                     | Run offline deterministic agent eval (`v1.0.0` + `v2.0.0` safety gates)  |
| `pnpm eval:agent:v1`                  | Run preserved Phase 7 baseline eval (`v1.0.0`, 30 cases)                 |
| `pnpm eval:agent:v2`                  | Run expanded Phase 9 eval (`v2.0.0`, 126 cases)                          |
| `pnpm security:secrets`               | Run Gitleaks secret scan (including staged Git index)                    |
| `pnpm check`                          | Run `format:check`, `lint`, `typecheck`, and `test`                      |
| `pnpm infra:up`                       | Start local PostgreSQL and Valkey via Docker Compose                     |
| `pnpm infra:down`                     | Stop local Docker Compose services                                       |
| `pnpm infra:status`                   | Show container status                                                    |
| `pnpm infra:logs`                     | Inspect recent container logs                                            |
| `pnpm infra:health`                   | Show container table with health state                                   |
| `pnpm db:generate`                    | Generate Prisma Client                                                   |
| `pnpm db:migrate`                     | Create/apply Prisma migrations in development                            |
| `pnpm db:migrate:deploy`              | Apply committed migrations (CI / fresh environments)                     |
| `pnpm db:migrate:status`              | Verify Prisma migration status against the configured database           |
| `pnpm db:seed`                        | Run idempotent dev-only seed (fails closed outside `development`/`test`) |
| `pnpm queue:smoke`                    | Execute real BullMQ ↔ Valkey enqueue/consume smoke test                  |
| `pnpm docker:build`                   | Build all 5 production container targets (`docker-compose.full.yml`)     |
| `pnpm docker:isolated:env`            | Generate random isolated secrets without printing values                 |
| `pnpm docker:isolated:up`             | Start strictly isolated containerized stack (`13000`/`14000`/`15434`)    |
| `pnpm docker:isolated:down`           | Stop and remove isolated stack containers and volumes                    |
| `pnpm bench:run`                      | Run local `grafana/k6:1.0.0` Scenarios 1–6 against `flowforge-isolated`  |
| `pnpm bench:recovery`                 | Run container-level failure & recovery Experiments A–D                   |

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
- [Threat Model (Phase 9)](docs/threat-model.md)
- [Observability & Monitoring Guide](docs/observability.md)
- [Offline AI Evaluation Guide](docs/ai-evaluation.md)
- [Phase 9 Verification Report](docs/phase-9-verification.md)
- [Deployment Guide (Phase 10)](docs/deployment.md)
- [Performance Benchmarks & Recovery Report (Phase 10)](docs/benchmarks.md)
- [Phase 10 Verification Report](docs/phase-10-verification.md)
- [Architectural Decision Records](docs/decisions/)

## Known Limitations (Phase 10)

- External email verification, password recovery via email, and enterprise SSO are **not** implemented (strict zero-cost policy).
- **LIVE MODEL QUALITY: NOT VERIFIED.** Automated agent evaluation uses deterministic mock responses (`flowforge-mock-triage-v1`); real Gemini, Groq, and Ollama quality requires explicitly enabled free-tier credentials.
- Live external connector writes (`CONNECTOR_LIVE_WRITES_ENABLED=false`) remain disabled by default; governed write paths are verified via fixture transports and controlled spies.
- `prom-client@15.1.3` emits a package deprecation warning (zero known security vulnerabilities under `pnpm audit`); migration to a maintained metrics exporter is tracked as follow-up work.
- Fencing tokens protect durable PostgreSQL state transitions against stale workers; universal **exactly-once external side effects** are **not** claimed.
