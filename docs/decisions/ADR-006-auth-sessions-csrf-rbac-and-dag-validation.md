# ADR-006: Authentication, Opaque Sessions, CSRF, RBAC, Workflows & DAG Validation

- **Date:** 2026-12-26
- **Status:** Accepted (Phase 3)

## Context

Phase 3 adds self-hosted multi-tenant authentication, role-based access control, workflow management, DAG validation, and durable audit logging under a strict zero-cost constraint (no paid auth SaaS, email providers, or SSO).

## Decisions

1. **Password Hashing — Argon2id (`@node-rs/argon2@2.2.2`):**
   - OWASP-aligned baseline: `memoryCost = 19456 KiB` (19 MiB), `timeCost = 2`, `parallelism = 1`.
   - Zero transitive npm dependencies; prebuilt Windows and Linux N-API binaries.
   - Bounded concurrency semaphore (`ARGON2_MAX_CONCURRENCY = 4`) prevents CPU/memory exhaustion under burst login load.
   - Passwords validated `12..128` characters with **no silent truncation**.
   - Precomputed dummy Argon2id hash verified on missing users or locked/placeholder non-`$argon2id$` hashes to mitigate timing-based user enumeration.

2. **Server-Managed Opaque Sessions in PostgreSQL:**
   - 256 bits of CSPRNG entropy (`crypto.randomBytes(32).toString('base64url')`).
   - Only the SHA-256 hash (`sessions.token_hash`) is persisted; raw tokens are never logged or stored in `localStorage`/`sessionStorage`.
   - `HttpOnly`, `SameSite=Lax`, `Path=/`, no broad `Domain`. `SESSION_COOKIE_SECURE=true` is enforced when `NODE_ENV=production`; `false` is allowed only as an explicit loopback HTTP development/test exception.
   - Configurable `SESSION_TTL_HOURS` (default `168` h / 7 days). Shorter TTL improves compromise window; longer TTL reduces login friction.
   - Sessions rotate on authentication boundaries (login/register revoke any previously presented cookie) and revoke explicitly on logout.

3. **Same-Origin Proxy & Session-Bound CSRF:**
   - Next.js rewrites `/api/v1/:path*` to `API_INTERNAL_BASE_URL` so browser requests share the `http://localhost:3000` origin with cookies.
   - `OriginCheckGuard` validates `Sec-Fetch-Site`, `Origin`, and `Referer` on all unsafe requests (`POST`/`PUT`/`PATCH`/`DELETE`), including unauthenticated `/auth/login` and `/auth/register`, and rejects `Origin: null` as well as stripped `Origin`/`Referer` requests carrying browser indicators (`Sec-Fetch-*`, `Mozilla/` User-Agent, HTML form `Content-Type`, or `Cookie`).
   - `CsrfGuard` requires `X-CSRF-Token` derived via HMAC-SHA256 from `(CSRF_SECRET, sessionId, sessionTokenHash)` and verified with `crypto.timingSafeEqual`.

4. **Fail-Closed Valkey Rate Limiting:**
   - Atomic Lua script (`INCR` + conditional `EXPIRE` + `PTTL`) using HMAC-hashed keys (no raw email addresses or client IPs stored in Valkey keys).
   - Enforced before expensive Argon2id verification on `/auth/login` (IP + account limits) and `/auth/register` (IP limit).
   - Returns HTTP `429` with `Retry-After`. **Fails closed (`503 SERVICE_UNAVAILABLE`)** when Valkey is unreachable.
   - Does not trust arbitrary `X-Forwarded-For` headers for rate-limit bypass.

5. **Multi-Tenancy, Default-Deny RBAC & Concurrency Protection:**
   - Centralized `ROLE_PERMISSIONS` matrix in `@flowforge/contracts` (`OWNER`, `EDITOR`, `APPROVER`, `VIEWER`).
   - `WorkspacePermissionGuard` derives actor solely from `req.auth` and defaults to deny (`403`).
   - Workspace updates and member add/role-change/remove transactions lock the workspace row (`SELECT ... FOR UPDATE`), re-verify the caller is still an `OWNER` inside the transaction (closing TOCTOU windows), and prevent concurrent operations from yielding zero `OWNER`s (`409 CONFLICT`).

6. **Immutable Workflow Versions & Composite Tenant FKs:**
   - `workflow_versions(workspace_id, workflow_id)` references `workflows(workspace_id, id)`.
   - `workflows(workspace_id, id, active_version_id)` references `workflow_versions(workspace_id, workflow_id, id)` (incremental migration `20261226013600_phase3_active_version_workflow_integrity`, unique index `uq_workflow_versions_ws_wf_id`), ensuring an active version belongs to the exact workflow and workspace while permitting `NULL`.
   - Phase 4 `workflow_runs` must enforce `(workspace_id, workflow_id, workflow_version_id) -> workflow_versions(workspace_id, workflow_id, id)` with `ON DELETE RESTRICT`.
   - PostgreSQL `BEFORE UPDATE` trigger `trg_workflow_versions_immutable` blocks updates to published versions.
   - Publishing locks the workflow row (`SELECT ... FOR UPDATE`), enforces `expectedDraftRevision`, validates via Kahn's $O(V+E)$ DAG validator, computes a canonical sorted-key SHA-256 digest, increments `version` monotonically, updates `active_version_id`, and writes a transactional `audit_events` row.

7. **Pure $O(V+E)$ DAG Validator (`@flowforge/engine`):**
   - Index-pointer Kahn topological sort + BFS reachability check from the unique trigger node.
   - Explicitly reports `executableInCurrentPhase: false` so graph validity is never misrepresented as execution capability.

## Explicit Non-Goals (Zero-Cost Scope)

- External email verification, password recovery emails, and enterprise SSO/SAML/OIDC are **not** implemented in Phase 3 (they would require external email or identity infrastructure).
- Workflow runtime execution, outbox dispatch, connectors, AI agents, and React Flow visual canvas belong to Phase 4+.
