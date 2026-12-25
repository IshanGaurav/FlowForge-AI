# FlowForge AI — Phase 2 Verification Record

**Date:** 2026-12-25 (updated after Phase 2 dependency security & compatibility review)  
**Environment:** Windows (PowerShell 5.1) + Docker Desktop  
**Scope:** Phase 2 foundation only (no Phase 3+ business logic implemented)

## 1. Local Toolchain & Core Stack Verified

| Component                                                       | Verified Version                            |
| --------------------------------------------------------------- | ------------------------------------------- |
| Node.js                                                         | `v24.24.0`                                  |
| npm                                                             | `11.21.3`                                   |
| pnpm                                                            | `12.30.1`                                   |
| Git                                                             | `2.51.2.windows.1`                          |
| Docker                                                          | `29.10.2`                                   |
| Docker Compose                                                  | `v5.8.1`                                    |
| Prisma ORM (`prisma` / `@prisma/client` / `@prisma/adapter-pg`) | `7.10.1` (upgraded from EOL `6.19.3`)       |
| `pg` / `@types/pg`                                              | `8.23.1`                                    |
| BullMQ (`bullmq`) + `ioredis`                                   | `6.9.2` (upgraded from `5.81.6`) + `5.11.1` |

## 2. Docker Infrastructure Status

| Service              | Image                         | Exposed Port               | Status    |
| -------------------- | ----------------------------- | -------------------------- | --------- |
| `flowforge-postgres` | `postgres:17.12-alpine`       | `127.0.0.1:5433->5432/tcp` | `healthy` |
| `flowforge-valkey`   | `valkey/valkey:8.1.13-alpine` | `127.0.0.1:6379->6379/tcp` | `healthy` |

> Host port `5432` was already occupied by an unrelated local process (PID `8152`). Local `.env` overrides `POSTGRES_PORT=5433` so the existing host listener is untouched. `.env.example`, `docker-compose.yml`, and `.github/workflows/ci.yml` keep default port `5432` for clean installs and CI.

## 3. Database Migration & Hardened Seed Verification

- `pnpm db:generate`: **Passed** (sandboxed, `101ms`) — Rust-free Prisma Client `7.10.1` generated to `packages/database/src/generated/prisma` (gitignored).
- `pnpm db:migrate:status`: **Passed** — `1 migration found in prisma/migrations`, **`Database schema is up to date!`** (zero drift; `20261225171812_init_foundation` preserved intact).
- `pnpm db:migrate:deploy`: **Passed** — `No pending migrations to apply.`
- `pnpm db:seed` (run twice): **Passed** — idempotently reported `accountLocked: true`.
- Direct PostgreSQL verification: `dev-owner@flowforge.local` stores `!LOCKED_DEV_SEED_NON_AUTHENTICABLE_ACCOUNT!` (not an Argon2id PHC hash; cannot authenticate; fails closed outside `development`/`test`).

## 4. Build, Lint, Format, Typecheck & Test Results (Post-Upgrade Local)

| Command                          | Status | Actual Output Summary                                                                                                              |
| -------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile` | Passed | Lockfile up to date and passes supply-chain policies (`cron-parser@4.9.0` deprecation removed)                                     |
| `pnpm run build`                 | Passed | All 7 packages + all 4 apps (`api`, `worker`, `scheduler`, `web` Next.js 16.5.3 Turbopack) built cleanly                           |
| `pnpm run format:check`          | Passed | All matched files use Prettier code style (`docs/FlowForge_AI_Phase_1_Specification.md` preserved untouched via `.prettierignore`) |
| `pnpm run lint`                  | Passed | ESLint exited `0` (includes `apps/web/**` restricted-import boundary)                                                              |
| `pnpm run typecheck`             | Passed | All 11 workspace projects passed `tsc --noEmit`                                                                                    |
| `pnpm run test`                  | Passed | 6 unit test files passed, **20/20 tests passed** (includes `seed-security.test.ts`)                                                |
| `pnpm run test:integration`      | Passed | 4 integration test files passed, **7/7 tests passed**                                                                              |
| `pnpm run queue:smoke`           | Passed | Real BullMQ `6.9.2` ↔ Valkey `8.1.13-alpine` smoke test (`durationMs: 76`, `checksumVerified: true`)                               |

## 5. Live API & Frontend Probe Results (No Browser Automation)

- `GET http://127.0.0.1:4000/api/v1/health/live` → `200`, `x-request-id: 927dc27b-7680-4659-8392-34552a33f73d`, `status: "ok"`
- `GET http://127.0.0.1:4000/api/v1/health/live` (`Origin: http://localhost:3000`) → `200`, `Access-Control-Allow-Origin: http://localhost:3000`
- `GET http://127.0.0.1:4000/api/v1/health/live` (`Origin: http://evil.example`) → `200`, `Access-Control-Allow-Origin` omitted
- `GET http://127.0.0.1:4000/api/v1/health/ready` → `200`, `status: "ready"`, `postgres: { status: "up", latencyMs: 330 }`, `valkey: { status: "up", latencyMs: 301 }`
- `GET http://127.0.0.1:4000/api/docs-json` → `200`, OpenAPI `3.0.0`, documents `/api/v1/health/live` and `/api/v1/health/ready`
- `GET http://127.0.0.1:3000` → `200`, HTML contains `FlowForge`, `Prisma 7`, and `BullMQ 6`

Both temporary verification processes were terminated cleanly after probing.

## 6. Dependency Audit (`pnpm audit`) — Final Remediation Results

### All 5 Advisories Resolved (0 Known Vulnerabilities Remaining)

| Package        | Advisory              | Before   | After    | Resolution                                                            |
| -------------- | --------------------- | -------- | -------- | --------------------------------------------------------------------- |
| `deepmerge-ts` | `GHSA-ggr8-5vv4-36mx` | `7.1.5`  | `8.0.2`  | Upgraded Prisma `6.19.3` → `7.10.1`                                   |
| `semver`       | `GHSA-rfgr-cjwv-66j6` | `7.8.5`  | `7.8.6`  | Upgraded BullMQ `5.81.6` → `6.9.2` (single version workspace-wide)    |
| `cron-parser`  | `GHSA-r9w7-75q6-r884` | `4.9.0`  | `5.10.7` | Upgraded BullMQ `5.81.6` → `6.9.2` (also clears deprecation)          |
| `effect`       | `GHSA-7589-6fvf-x4pw` | `3.20.0` | `3.22.6` | Scoped override `'@prisma/config@7.10.1>effect': 3.22.6` (same major) |
| `mysql2`       | `GHSA-f763-mv98-7rv9` | `3.24.4` | `3.27.0` | Scoped override `'prisma@7.10.1>mysql2': 3.27.0` (same major)         |

- `pnpm audit` result: **`No known vulnerabilities found`** (exit code `0`, no suppression applied).
- Neither `effect` nor `mysql2` is reachable during PostgreSQL-based runtime execution (`@prisma/client@7.10.1` depends only on `@prisma/client-runtime-utils@7.10.1`; MySQL is never used).
- Scoped overrides automatically stop applying on future Prisma `7.x` upgrades; remove them once upstream pins patched versions.
- Post-remediation verification passed: `pnpm install --frozen-lockfile` (`242ms`), `pnpm db:generate` (`137ms`), `pnpm db:migrate:status` (`Database schema is up to date!`), `pnpm queue:smoke` (`174ms`, `checksumVerified: true`), `pnpm check` (**7 unit test files / 23 tests**), `pnpm test:integration` (**4 integration test files / 7 tests**), and `pnpm build` (all 7 packages + 4 apps).
- Remaining deprecated packages noted by pnpm: `eslint@9.39.5` and `node-abort-controller@3.1.1`.

## 7. Additional Phase 2 Corrections Verified (2026-12-26)

- **NestJS `LegacyRouteConverter` fix:** Replaced `consumer.apply(CorrelationIdMiddleware).forRoutes('*')` with `forRoutes('{*path}')` in `apps/api/src/app.module.ts`. Live production startup probe confirmed `LEGACY_ROUTE_WARNING: false` and `API_STDERR_EMPTY: true`.
- **Sanitized HTTP request logging:** Added `getSafeRequestPath()` in `apps/api/src/common/http/request-path.ts` and updated `RequestLoggingInterceptor` and `SanitizedHttpExceptionFilter` to strip query strings, fragments, embedded credentials, and bearer tokens before logging. Verified via `apps/api/src/__tests__/request-logging.unit.test.ts` (3/3 passed) and live probe (`SECRET_LEAKED_IN_LOGS: false`).
- **Next.js `apps/web/AGENTS.md`:** Preserved the two `next dev`-managed comment blocks and prepended FlowForge AI precedence rules (architecture docs override CLI hints, no auto-upgrades of pinned dependencies, strict web/server boundary, zero-cost & offline-safe font policy).
- **Re-verification results:** `pnpm run check` passed (**7 unit test files / 23 tests**), `pnpm run build` passed (all 7 packages + 4 apps), `pnpm test:integration` passed (**4 integration test files / 7 tests**).

## 8. Local vs Remote CI Status

- **Local verification:** **Completed and passed** (all post-upgrade checks executed locally on Windows).
- **Remote GitHub Actions CI (`.github/workflows/ci.yml`):** **Implemented, NOT yet verified remotely** (repository has not been pushed to GitHub).
- **Manual browser visual check (`http://localhost:3000`):** **Pending user manual review**.
