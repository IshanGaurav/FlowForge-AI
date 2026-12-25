# FlowForge AI — Phase 3 Verification Record

**Date:** 2026-12-26  
**Baseline commit:** `90e33c6` (`main`)  
**Environment:** Windows (PowerShell 5.1), Node.js `v24.24.0`, pnpm `12.30.1`, Docker Compose (`postgres:17.12-alpine` on `127.0.0.1:5433`, `valkey/valkey:8.1.13-alpine` on `127.0.0.1:6379`)  
**Scope:** Phase 3 only (Auth, Sessions, CSRF, Rate Limiting, Multi-Tenancy, RBAC, Workflows, Immutable Versions, DAG Validation, Audit Foundation, Frontend Screens). No Phase 4 runtime execution engine implemented.

## 1. Argon2id Local Benchmark (`@node-rs/argon2@2.2.2`)

Command: `pnpm --filter @flowforge/api benchmark:argon2`

```json
{
  "algorithm": "argon2id",
  "memoryCostKiB": 19456,
  "timeCost": 2,
  "parallelism": 1,
  "iterations": 5,
  "hashMs": [37.09, 34.01, 37.4, 38.79, 36.44],
  "avgHashMs": 36.75,
  "verifyMs": [30.5, 29.23, 28.67, 29.05, 28.18],
  "avgVerifyMs": 29.13,
  "phcPrefix": "$argon2id$v=19$m=19456,t=2,p=1$N"
}
```

## 2. Database Migration & Schema Integrity

- Preserved Phase 2 migration `20261225171812_init_foundation` untouched.
- Applied incremental migration `20261225194800_phase3_workflows_and_audit` (`workflows`, `workflow_versions`, `audit_events`, composite tenant FKs, `CHECK` constraints, `BEFORE UPDATE` immutability trigger `trg_workflow_versions_immutable`).
- `pnpm db:migrate:status`: **`2 migrations found in prisma/migrations — Database schema is up to date!`**
- `pnpm db:generate`: **Passed** (`Prisma Client 7.10.1`, `169ms`).

## 3. Command Verification Results (Local)

| Command                          | Exit | Actual Result                                                                                                                       |
| -------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile` | `0`  | Passed (`252ms`), lockfile passes supply-chain policies                                                                             |
| `pnpm audit`                     | `0`  | **`No known vulnerabilities found`** (0 vulnerabilities)                                                                            |
| `pnpm db:generate`               | `0`  | Prisma Client `7.10.1` generated cleanly                                                                                            |
| `pnpm db:migrate:deploy`         | `0`  | Applied `20261225194800_phase3_workflows_and_audit`                                                                                 |
| `pnpm db:migrate:status`         | `0`  | `Database schema is up to date!`                                                                                                    |
| `pnpm queue:smoke`               | `0`  | Passed (`149ms`, `checksumVerified: true`, BullMQ `6.9.2` ↔ Valkey `8.1.13-alpine`)                                                 |
| `pnpm run check`                 | `0`  | Prettier clean, ESLint clean, all 11 workspaces typecheck clean, **11 unit test files / 40 tests passed** (23 Phase 2 + 17 Phase 3) |
| `pnpm test:integration`          | `0`  | **6 integration test files / 11 tests passed** (`20.67s`; 7 Phase 2 + 4 Phase 3)                                                    |
| `pnpm run build`                 | `0`  | All 7 packages + all 4 apps built cleanly (Next.js routes: `/`, `/login`, `/register`, `/members`, `/workflows`, `/workflows/[id]`) |

## 4. Live Same-Origin Proxy Probe (No Browser Automation)

Probed built `apps/api/dist/main.js` + `next start -p 3000 -H 127.0.0.1` through `http://127.0.0.1:3000/api/v1/*`:

- `PROXY_HEALTH`: `200`, `200`
- `REGISTER`: `201`, `hasCookie: true`, `role: OWNER`
- `CREATE_WF`: `201`, `rev: 1`
- `VALIDATE_WF`: `200`, `valid: true`, `execNow: false`
- `PUBLISH_WF`: `201`, `version: 1`, `digestLen: 64`
- `LOGOUT`: `200`
- Pages: `/` (`200`), `/login` (`200`), `/register` (`200`), `/members` (`200`), `/workflows` (`200`)
- `LEGACY_ROUTE_WARNING`: `false`

Temporary probe user/workspace rows were deleted and both server processes were terminated cleanly.

## 5. Final Consistency & Security Review (2026-12-26)

- **3-column `Workflow.activeVersion` composite FK:** Incremental non-destructive migration `20261226013600_phase3_active_version_workflow_integrity` adds `uq_workflow_versions_ws_wf_id` on `workflow_versions(workspace_id, workflow_id, id)` and replaces the 2-column FK with `workflows_workspace_id_id_active_version_id_fkey` (`(workspace_id, id, active_version_id) -> workflow_versions(workspace_id, workflow_id, id)`). Nullable `active_version_id` remains valid under `MATCH SIMPLE`. Integration tests verified PostgreSQL rejects (`23503`) both same-workspace cross-workflow and cross-workspace references.
- **Immutable workflow history:** Confirmed publishing v1 → editing draft → publishing v3 → archiving leaves v1's `definition` and `digest` intact and readable; DB trigger `trg_workflow_versions_immutable` rejects `UPDATE` (`23000`). Phase 4 `workflow_runs` referential-integrity requirement (`(workspace_id, workflow_id, workflow_version_id) -> workflow_versions(workspace_id, workflow_id, id) ON DELETE RESTRICT`) documented in `docs/architecture.md` and `ADR-006`.
- **Origin/CSRF hardening:** `OriginCheckGuard` now rejects `Origin: null` and missing `Origin`/`Referer` whenever browser/form indicators are present (`Sec-Fetch-*`, `Mozilla/` User-Agent, HTML form `Content-Type`, or `Cookie`), while allowing non-browser JSON API clients without cookies/browser markers. Integration tests verify `Origin: null`, `Sec-Fetch-Mode: navigate`, `application/x-www-form-urlencoded`, active cross-user CSRF tokens, and simulated frontend reload (`GET /auth/me` restoring session + valid CSRF token).
- **Transactional RBAC recheck:** Added `assertActorIsOwnerInTx()` (`SELECT ... FOR UPDATE` on workspace row + `OWNER` membership recheck) inside `WorkspacesService` transactions (`updateWorkspace`, `addMember`, `updateMemberRole`, `removeMember`). Revoked members and losing racing owners fail with `403`.
- **Re-verification results:** `pnpm db:generate` (`172ms`), `pnpm db:migrate:deploy` (`No pending migrations to apply`), `pnpm db:migrate:status` (`3 migrations`, `Database schema is up to date!`), `pnpm audit` (`No known vulnerabilities found`), `pnpm run check` (**11 unit test files / 40 tests**), `pnpm test:integration` (**6 integration test files / 11 tests**), `pnpm run build` (all 7 packages + 4 apps) — all exit `0`.

## 6. Remote CI & Manual Browser Verification

- **Remote GitHub Actions CI (`.github/workflows/ci.yml`):** Updated with Phase 3 env vars; **NOT yet pushed or executed remotely** for Phase 3 changes.
- **Manual browser verification (`http://localhost:3000`):** Pending user manual walkthrough (no automated browser tooling used).
