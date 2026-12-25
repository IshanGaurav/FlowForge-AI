# FlowForge AI — Architecture (Phase 3 Baseline)

This document aligns the implemented Phase 3 repository with the approved [Phase 1 Specification](FlowForge_AI_Phase_1_Specification.md).

## 1. System Topology

FlowForge AI runs as a modular monolith NestJS API (`apps/api`, port `4000`), dedicated `apps/worker` and `apps/scheduler` processes, and a Next.js App Router frontend (`apps/web`, port `3000`) proxying `/api/v1/*` same-origin to the API.

- **PostgreSQL 17** is the canonical durable source of truth (users, sessions, workspaces, memberships, workflows, immutable versions, audit events).
- **Valkey 8 + BullMQ 6** provide asynchronous queue transport and atomic authentication rate limiting (fail-closed `503` if unavailable).

## 2. Authentication & Session Lifecycle

```mermaid
sequenceDiagram
  participant B as Browser (Next.js same-origin)
  participant P as Next.js /api/v1 Rewrite
  participant A as NestJS API
  participant V as Valkey Rate Limit
  participant DB as PostgreSQL

  B->>P: POST /api/v1/auth/login (email, password)
  P->>A: Forward request
  A->>A: OriginCheckGuard (Origin / Referer / Sec-Fetch-Site)
  A->>V: Atomic Lua INCR (HMAC IP & account keys)
  V-->>A: Allowed (or 429 / fail-closed 503)
  A->>DB: Find user by normalized email
  A->>A: Argon2id verify (or dummy hash if missing/locked)
  A->>DB: Revoke prior session + insert new SHA-256 tokenHash
  A-->>B: Set-Cookie ff_session (HttpOnly, SameSite=Lax) + {user, workspaces, csrfToken}
```

- **Session token:** 256-bit CSPRNG opaque token; only its SHA-256 hash is stored in `sessions.token_hash`.
- **Cookie policy:** `HttpOnly`, `SameSite=Lax`, `Path=/`, no broad `Domain`. `SESSION_COOKIE_SECURE=true` is enforced when `NODE_ENV=production` (`false` only as explicit loopback HTTP dev/test exception).
- **Expiry:** Configurable via `SESSION_TTL_HOURS` (default `168` h).
- **CSRF defense:** HMAC-SHA256 token bound to `(CSRF_SECRET, sessionId, sessionTokenHash)` sent via `X-CSRF-Token` and verified with `crypto.timingSafeEqual`. Kept strictly in React memory (never `localStorage` / `sessionStorage`).
- **Not implemented in Phase 3:** External email verification, password recovery via email, and enterprise SSO.

## 3. Centralized RBAC Permission Matrix

| Permission                                | OWNER | EDITOR | APPROVER | VIEWER |
| ----------------------------------------- | :---: | :----: | :------: | :----: |
| `workspace:read`                          |   ✓   |   ✓    |    ✓     |   ✓    |
| `workspace:update`                        |   ✓   |   —    |    —     |   —    |
| `members:read` / `members:manage`         |   ✓   |   —    |    —     |   —    |
| `workflows:read`                          |   ✓   |   ✓    |    ✓     |   ✓    |
| `workflows:write` / `publish` / `archive` |   ✓   |   ✓    |    —     |   —    |
| `workflows:execute` _(Phase 4+)_          |   ✓   |   ✓    |    —     |   —    |
| `credentials:manage` _(Phase 6+)_         |   ✓   |   —    |    —     |   —    |
| `approvals:decide` _(Phase 8+)_           |   ✓   |   —    |    ✓     |   —    |
| `audit:read`                              |   ✓   |   —    |    —     |   —    |

Default deny: `WorkspacePermissionGuard` rejects any missing permission metadata, non-membership, or unpermitted role with HTTP `403`. Member role changes and removals acquire `SELECT id FROM workspaces WHERE id = $1 FOR UPDATE` so concurrent mutations can never leave zero `OWNER`s.

## 4. Updated Entity-Relationship Diagram (Phase 3)

```mermaid
erDiagram
  USER ||--o{ SESSION : owns
  USER ||--o{ MEMBERSHIP : holds
  WORKSPACE ||--o{ MEMBERSHIP : contains
  WORKSPACE ||--o{ WORKFLOW : owns
  WORKFLOW ||--o{ WORKFLOW_VERSION : publishes
  WORKFLOW ||--o| WORKFLOW_VERSION : activeVersion
  WORKSPACE ||--o{ AUDIT_EVENT : records
  USER ||--o{ AUDIT_EVENT : acts
```

Composite tenant foreign keys enforce strict ownership at the PostgreSQL layer:

- `workflow_versions(workspace_id, workflow_id)` → `workflows(workspace_id, id)` (`ON DELETE CASCADE`).
- `workflows(workspace_id, id, active_version_id)` → `workflow_versions(workspace_id, workflow_id, id)` (via unique index `uq_workflow_versions_ws_wf_id`; nullable `active_version_id` allowed under PostgreSQL `MATCH SIMPLE` semantics). This guarantees an active version belongs to **both** the same workspace **and** the exact same workflow.
- A `BEFORE UPDATE` trigger (`trg_workflow_versions_immutable`) blocks edits to published versions.

### Phase 4 `WorkflowRun` Referential-Integrity Requirement

When `workflow_runs` is introduced in Phase 4, it MUST reference immutable published versions via the 3-column composite FK `(workspace_id, workflow_id, workflow_version_id) -> workflow_versions(workspace_id, workflow_id, id)` with **`ON DELETE RESTRICT`** so versions referenced by historical runs cannot be deleted or cross-linked across workflows or workspaces.

## 5. Workflow Publication & DAG Validation

```mermaid
sequenceDiagram
  participant C as Client
  participant A as NestJS WorkflowsService
  participant E as @flowforge/engine
  participant DB as PostgreSQL

  C->>A: POST /workflows/:id/publish (expectedDraftRevision)
  A->>DB: BEGIN + SELECT workflows ... FOR UPDATE
  A->>A: Verify not archived & draftRevision === expected
  A->>E: validateWorkflowGraph(draftDefinition)
  E-->>A: O(V+E) Kahn sort + BFS reachability + config check
  A->>E: computeWorkflowDigest(canonical JSON)
  A->>DB: INSERT workflow_versions (monotonic version)
  A->>DB: UPDATE workflows SET active_version_id
  A->>DB: INSERT audit_events (workflow.published)
  A->>DB: COMMIT
  A-->>C: 201 { version, validation, workflow }
```

### DAG Validation Dry Run & Complexity

- **Algorithm:** Kahn's topological sort with an index-pointer queue (no `Array.shift()`), plus BFS reachability from the unique trigger node.
- **Complexity:** $O(V + E)$ time, $O(V + E)$ space.
- **Checks:** Byte size (`<= 256 KiB`), `schemaVersion === 1`, node/edge limits (`<= 100`/`<= 200`), unique node IDs, strict per-node config schemas (no `eval`/arbitrary JS), exactly one trigger, no self-loops, no duplicate edges, allowed output ports (`condition`: `true`/`false`; `output`: none; others: `default`), `join` requires `>= 2` inbound edges, cycle detection, and unreachable-node detection.
- **Clear boundary:** Validation returns `executableInCurrentPhase: false` in Phase 3; graph validity does not claim runtime execution exists yet.

## 6. Security Requirements Carried Forward

- **Phase 3 Auth Seed Contract:** Login rejects any stored `passwordHash` not matching `$argon2id$` before verification. Production deployments must never run `pnpm db:seed`.
- **Phase 4+ Scheduled Cron Validation:** User-supplied cron expressions must be validated before parsing with max length (`<= 100` chars), ASCII allowlist, 5-field UTC syntax, bounded expansion limits, minimum interval (`>= 1 minute`), and `cron-parser >= 5.10.1`.
- **Phase 4+ Remaining Roadmap:** Durable run execution, transactional outbox dispatcher, worker node execution, React Flow visual canvas, GitHub/Slack/SSRF-safe HTTP connectors, encrypted credentials, AI agent harness, MCP adapter, human approvals, and SSE live timelines.
