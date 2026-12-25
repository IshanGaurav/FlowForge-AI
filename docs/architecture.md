# FlowForge AI — Architecture (Phase 2 Foundation)

This document aligns the implemented Phase 2 repository with the approved [Phase 1 Specification](FlowForge_AI_Phase_1_Specification.md).

## 1. Architectural Style

FlowForge AI starts as a **modular monolith API** (`apps/api`) paired with dedicated background processes (`apps/worker`, `apps/scheduler`) and a separate frontend (`apps/web`), all sharing strongly typed workspace packages inside a single `pnpm` monorepo.

- **PostgreSQL 17** is the canonical, durable source of truth.
- **Valkey 8 + BullMQ 6** provide asynchronous job transport only — never the sole durable record of workflow execution state.

## 2. Package Boundaries & Dependency Direction

```text
apps/web  ──────────────────────────────▶ @flowforge/contracts
apps/api  ───────────▶ @flowforge/contracts, @flowforge/database, @flowforge/telemetry
apps/worker ─────────▶ @flowforge/contracts, @flowforge/database, @flowforge/telemetry
apps/scheduler ──────▶ @flowforge/contracts, @flowforge/database, @flowforge/telemetry

packages/database ───▶ @flowforge/contracts
packages/engine ─────▶ @flowforge/contracts   (conceptual interfaces only in Phase 2)
packages/agent ──────▶ @flowforge/contracts   (conceptual interfaces only in Phase 2)
packages/connectors ─▶ @flowforge/contracts   (conceptual interfaces only in Phase 2)
packages/test-utils ─▶ @flowforge/contracts
```

### Enforced Frontend Boundary

`eslint.config.mjs` applies `no-restricted-imports` to `apps/web/**`, preventing accidental imports of `@flowforge/database`, `@flowforge/telemetry`, `@flowforge/engine`, `@flowforge/agent`, `@flowforge/connectors`, `prisma`, `@prisma/client`, `bullmq`, `ioredis`, `dotenv`, or `pino`.

## 3. Implemented Components (Phase 2)

| Component              | Responsibility                                                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@flowforge/contracts` | Zod schemas for identifiers, slugs, enums, API error envelope, pagination, health responses, smoke-test queue payload/result, and sanitized `parseEnv()`.                                                                                                                                  |
| `@flowforge/telemetry` | Pino structured logger with redaction rules for credentials, tokens, cookies, and connection URLs, plus `sanitizeErrorMessage()`.                                                                                                                                                          |
| `@flowforge/database`  | Prisma 7.10.1 (`@prisma/adapter-pg` + `pg`) schema (`User`, `Session`, `Workspace`, `Membership`), initial SQL migration with CHECK constraints, guarded dev-only seed using locked sentinel hash, and bounded `checkDatabaseHealth()`.                                                    |
| `@flowforge/api`       | NestJS 12 API on port 4000 with global `/api/v1` prefix, `helmet` security headers, explicit CORS allowlist, `x-request-id` correlation middleware, sanitized exception filter, structured request logging, Swagger (`/api/docs`), graceful shutdown, `/health/live`, and `/health/ready`. |
| `@flowforge/worker`    | BullMQ 6.9.2 worker connected to Valkey 8 (`ioredis@5.11.1`), deterministic SHA-256 smoke-test job processor, standalone smoke-test runner with bounded timeout and guaranteed resource cleanup, plus long-running process foundation.                                                     |
| `@flowforge/scheduler` | Independent process verifying validated config, PostgreSQL connectivity, Valkey connectivity, periodic heartbeat logging, and graceful shutdown.                                                                                                                                           |
| `@flowforge/web`       | Next.js 16 App Router shell on port 3000 with Tailwind CSS 4, shadcn/ui primitives, original developer-oriented dark visual identity, responsive navigation, real backend liveness/readiness checks, loading skeletons, and error banners.                                                 |

## 4. Planned Components (Not Yet Implemented)

- **Phase 3:** Argon2id password hashing, opaque hashed sessions, CSRF defense, workspace RBAC guards, auth endpoints (`/auth/*`).
- **Phase 4:** DAG validator (Kahn topological sort), immutable `WorkflowVersion` publishing, transactional outbox dispatcher, lease fencing, conditional fork/join execution.
- **Phase 5:** React Flow visual workflow editor and execution dashboard.
- **Phase 6:** Signed GitHub webhooks, scheduled triggers, least-privilege GitHub/Slack/SSRF-safe HTTP connectors, encrypted credentials (`AES-256-GCM`).
- **Phase 7:** Bounded AI agent harness, free/local LLM provider adapters (`gemini`, `groq`, `ollama`, `mock`), read-only MCP adapter, quota reservations.
- **Phase 8+:** Atomic human approvals, dead-letter/rerun workflows, SSE live event streaming, OpenTelemetry/Prometheus/Grafana, evaluation dataset, k6 benchmarks.

## 5. Security Requirements Carried Forward to Later Phases

- **Phase 3 Authentication:** Login MUST reject any stored `passwordHash` not matching the Argon2id PHC prefix (`$argon2id$`) before invoking password verification. Production deployments MUST never run `pnpm db:seed`.
- **Phase 4+ Scheduled Workflow Cron Validation:** User-supplied cron expressions MUST be validated before parsing with: bounded expression length (e.g., `<= 100` chars), strict ASCII character allowlist, standard 5-field UTC syntax, bounded range/step/list expansion, minimum recurrence interval (e.g., `>= 1 minute`), and parsing timeout/resource limits, while keeping `cron-parser >= 5.10.1`.
