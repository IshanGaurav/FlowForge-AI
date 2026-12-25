# FlowForge AI

An original, self-hostable engineering-operations **Agentic Workflow and Execution Platform** built as a production-oriented software engineering portfolio project.

> **Current Phase:** **Phase 3 — Auth, Multi-Tenancy, RBAC, Workflow Management & DAG Validation.**
> Workflow execution engine, transactional outbox dispatch, React Flow visual canvas, connectors, AI agents, MCP integration, and approvals are **planned for Phase 4+** and are not yet implemented.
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
│   ├── engine/         # Conceptual DAG engine interfaces (planned Phase 3+)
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

| Command                  | Purpose                                                                  |
| ------------------------ | ------------------------------------------------------------------------ |
| `pnpm dev`               | Start `api`, `web`, `worker`, and `scheduler` in watch mode              |
| `pnpm build`             | Build all packages then all applications                                 |
| `pnpm build:packages`    | Build workspace packages only                                            |
| `pnpm build:apps`        | Build workspace applications only                                        |
| `pnpm lint`              | Run ESLint across the monorepo (includes web/server import boundaries)   |
| `pnpm typecheck`         | Run `tsc --noEmit` across all workspaces                                 |
| `pnpm format`            | Format repository files with Prettier                                    |
| `pnpm format:check`      | Verify Prettier formatting                                               |
| `pnpm test`              | Run unit tests (no Docker required)                                      |
| `pnpm test:integration`  | Run live PostgreSQL, Valkey, API, Worker, and Scheduler tests            |
| `pnpm check`             | Run `format:check`, `lint`, `typecheck`, and `test`                      |
| `pnpm infra:up`          | Start local PostgreSQL and Valkey via Docker Compose                     |
| `pnpm infra:down`        | Stop local Docker Compose services                                       |
| `pnpm infra:status`      | Show container status                                                    |
| `pnpm infra:logs`        | Inspect recent container logs                                            |
| `pnpm infra:health`      | Show container table with health state                                   |
| `pnpm db:generate`       | Generate Prisma Client                                                   |
| `pnpm db:migrate`        | Create/apply Prisma migrations in development                            |
| `pnpm db:migrate:deploy` | Apply committed migrations (CI / fresh environments)                     |
| `pnpm db:migrate:status` | Verify Prisma migration status against the configured database           |
| `pnpm db:seed`           | Run idempotent dev-only seed (fails closed outside `development`/`test`) |
| `pnpm queue:smoke`       | Execute real BullMQ ↔ Valkey enqueue/consume smoke test                  |

## Documentation

- [Phase 1 Specification](docs/FlowForge_AI_Phase_1_Specification.md)
- [Architecture Overview](docs/architecture.md)
- [Development Setup Guide](docs/development-setup.md)
- [Infrastructure Guide](infra/README.md)
- [Phase 2 Verification Report](docs/phase-2-verification.md)
- [Architectural Decision Records](docs/decisions/)

## Known Limitations (Phase 2)

- Authentication, authorization, RBAC guards, and real Argon2id password hashing are **not** implemented yet (planned for Phase 3). The dev seed uses an explicit non-auth placeholder string.
- DAG validation, workflow execution engine, transactional outbox dispatcher, and visual React Flow editor are **not** implemented yet.
- AI agent runtime, LLM adapters, MCP tool integration, and human approvals are **not** implemented yet.
- GitHub Actions CI is configured locally in `.github/workflows/ci.yml` but has **not** been pushed or executed remotely yet.
