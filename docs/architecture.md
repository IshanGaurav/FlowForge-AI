# FlowForge AI — Architecture (Phase 10 Baseline)

This document aligns the implemented repository (Phases 2–10) with the approved [Phase 1 Specification](FlowForge_AI_Phase_1_Specification.md). See [deployment.md](deployment.md) for container topology and [benchmarks.md](benchmarks.md) for measured performance/recovery results.

## 1. System Topology

FlowForge AI runs as a modular monolith NestJS API (`apps/api`, port `4000`), dedicated `apps/worker` and `apps/scheduler` processes, and a Next.js App Router frontend (`apps/web`, port `3000`) proxying `/api/v1/*` same-origin to the API.

- **PostgreSQL 17** is the canonical durable source of truth (users, sessions, workspaces, memberships, workflows, immutable versions, audit events, workflow runs, node runs, edge runs, node attempts, transactional outbox, and execution events).
- **Valkey 8 + BullMQ 6** provide asynchronous queue transport (`flowforge-workflow-nodes` separate from `flowforge-infra-smoke`) and atomic authentication rate limiting (fail-closed `503` if unavailable).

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

## 4. Updated Entity-Relationship Diagram (Phase 4)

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
  WORKFLOW ||--o{ WORKFLOW_RUN : executes
  WORKFLOW_VERSION ||--o{ WORKFLOW_RUN : snapshots
  WORKFLOW_RUN ||--o{ WORKFLOW_RUN : parentRun
  WORKFLOW_RUN ||--o{ NODE_RUN : contains
  WORKFLOW_RUN ||--o{ EDGE_RUN : tracks
  NODE_RUN ||--o{ NODE_ATTEMPT : records
  NODE_RUN ||--o{ OUTBOX : dispatches
  WORKFLOW_RUN ||--o{ EXECUTION_EVENT : logs
```

Composite tenant foreign keys enforce strict ownership at the PostgreSQL layer:

- `workflow_versions(workspace_id, workflow_id)` → `workflows(workspace_id, id)` (`ON DELETE CASCADE`).
- `workflows(workspace_id, id, active_version_id)` → `workflow_versions(workspace_id, workflow_id, id)` (via unique index `uq_workflow_versions_ws_wf_id`; nullable `active_version_id` allowed under PostgreSQL `MATCH SIMPLE` semantics).
- `workflow_runs(workspace_id, workflow_id, workflow_version_id)` → `workflow_versions(workspace_id, workflow_id, id)` (`ON DELETE RESTRICT`, implemented in Phase 4).
- `node_runs`, `edge_runs`, `execution_events` carry composite FKs to `workflow_runs(workspace_id, id)` (`ON DELETE CASCADE`).
- `node_attempts`, `outbox` carry composite FKs to `node_runs(workspace_id, run_id, id)` (`ON DELETE CASCADE`).
- Partial unique index `uq_workflow_runs_ws_wf_idem` enforces scoped idempotency on `(workspace_id, workflow_id, idempotency_key) WHERE idempotency_key IS NOT NULL`.
- A `BEFORE UPDATE` trigger (`trg_workflow_versions_immutable`) blocks edits to published versions.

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
- **Clear boundary:** `executableInCurrentPhase` is `true` strictly when the graph is valid **and** contains only deterministic Phase 4 nodes (`manualTrigger`, `transform`, `condition`, `join`, `output`). Otherwise `unsupportedExecutionNodeTypes` enumerates the non-executable types rejected with HTTP `422` on run creation.

## 6. Phase 4 Durable Execution Engine

### Execution & Node State Machines

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> RUNNING
  QUEUED --> CANCEL_REQUESTED
  QUEUED --> CANCELLED
  QUEUED --> FAILED
  RUNNING --> SUCCEEDED
  RUNNING --> FAILED
  RUNNING --> CANCEL_REQUESTED
  RUNNING --> CANCELLED
  RUNNING --> WAITING_APPROVAL: reserved
  RUNNING --> NEEDS_REVIEW: reserved
  CANCEL_REQUESTED --> CANCELLED
  CANCEL_REQUESTED --> FAILED
  SUCCEEDED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
  NEEDS_REVIEW --> [*]
```

Terminal states (`SUCCEEDED`, `FAILED`, `CANCELLED`, `NEEDS_REVIEW`) have zero outgoing edges.

**Canonical lock order (deadlock-free):**

- Claim transactions acquire `pg_advisory_xact_lock(hashtextextended('ff:ws_claim:' || $workspaceId, 0))` FIRST (serializing `WORKER_MAX_CONCURRENCY_PER_WORKSPACE` checks across independent worker processes and distinct workflow runs in the same workspace), then `SELECT id FROM workflow_runs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`.
- All other state-transition transactions (commit, cancel, recovery, promotion, reconciliation) lock `workflow_runs FOR UPDATE` first and never acquire the workspace claim advisory lock.

**Concurrency enforcement scope:**

- `WORKER_MAX_CONCURRENCY_PER_WORKSPACE` — **cluster-wide** across independent workers and distinct runs in the same workspace (PostgreSQL advisory lock + authoritative `node_runs` state). Deferred claims move to `RETRY_WAIT` without burning attempt budget and execute when capacity frees.
- `WORKER_CONCURRENCY` — **per worker process** (BullMQ local concurrency), **not** cluster-wide.

### Transactional Outbox & Worker Claim / Lease Fencing

```mermaid
sequenceDiagram
  participant API as NestJS RunsService
  participant DB as PostgreSQL
  participant S as Scheduler OutboxDispatcher
  participant Q as BullMQ / Valkey
  participant W as WorkerNodeProcessor

  API->>DB: BEGIN + Insert workflow_runs, node_runs, edge_runs, outbox(PENDING), events
  API->>DB: COMMIT (independent of Valkey availability)
  S->>DB: SELECT ... FOR UPDATE SKIP LOCKED -> CLAIMED (claim_owner, claim_until)
  S->>Q: add(jobId="node-{id}-gen-{gen}", attempts=1, IDs only)
  S->>DB: UPDATE outbox SET status=DISPATCHED WHERE claim_owner & claim_until > NOW()
  Q->>W: Deliver job (at-least-once)
  W->>DB: BEGIN + lock workspace claim slot + lock workflow_runs FOR UPDATE + verify READY & generation & concurrency
  W->>DB: Increment fence_token, attempt_count; insert node_attempts; set lease_until
  W->>DB: COMMIT
  Note over W: Execute node logic OUTSIDE DB tx (with periodic conditional heartbeat)
  W->>DB: BEGIN + lock workflow_runs FOR UPDATE + verify RUNNING, owner, fence_token, generation, lease_until > NOW()
  W->>DB: Persist output/error, resolve downstream edges/nodes, insert next outbox, events
  W->>DB: COMMIT
```

### Runtime DAG Dependency Resolution (`@flowforge/engine`)

- Trigger node starts `READY`; all others start `PENDING`; all edges start `UNRESOLVED`.
- On node completion, outgoing edges matching `activePorts` become `ACTIVE`; others become `INACTIVE`.
- Downstream `PENDING` nodes are evaluated once **all** inbound edges are resolved (no `UNRESOLVED` edges remain).
- Zero `ACTIVE` inbound edges → mark `SKIPPED` and cascade `INACTIVE` downstream via BFS.
- At least one `ACTIVE` inbound edge → mark `READY` (or `CANCELLED` if `stopReason` is active).
- Complexity: $O(V + E)$ per resolution step.

### Delivery Guarantees & Limitations

- **Guaranteed:** At-least-once queue delivery converted into idempotent logical PostgreSQL state transitions via unique constraints, dispatch generations, and monotonic fencing tokens.
- **Not claimed:** Universal exactly-once external API side effects. External write connectors (Phase 6+) require an external effect ledger and reconciliation loop.

### Retry, Recovery & Cancellation

- BullMQ runs with `attempts: 1`; PostgreSQL owns retry state (`RETRY_WAIT`, `next_attempt_at`).
- `RecoveryReconciler` runs: expired outbox claim reaping, due retry promotion, expired worker lease recovery (`LEASE_LOST` attempt recorded, retried or failed on budget exhaustion), and queue-to-DB reconciliation for stale `READY` nodes past the grace period.
- Cooperative cancellation sets `stop_reason = 'USER_CANCELLED'`, cancels `PENDING | READY | RETRY_WAIT` nodes immediately, aborts in-flight workers via heartbeat failure, and finalizes `CANCELLED` only when zero `RUNNING` nodes remain.
- Reruns create a new run ID linked via `parent_run_id` referencing the original immutable `workflow_version_id`.

## 7. Security Requirements Carried Forward

- **Phase 3 Auth Seed Contract:** Login rejects any stored `passwordHash` not matching `$argon2id$` before verification. Production deployments must never run `pnpm db:seed`.
- **Phase 6+ Remaining Roadmap:** AI agent harness (`aiAgent`), MCP tool integration, and human-in-the-loop approval execution (`humanApproval`, required before enabling real live external writes).

## 8. External Integrations, Vault, Triggers & Effect Ledger (Phase 6)

- **Encrypted Credential Vault ([ADR-009](decisions/ADR-009-credential-vault-and-key-rotation.md)):** AES-256-GCM with 256-bit environment keyring (`CREDENTIAL_ENCRYPTION_KEYS`), fresh 96-bit nonces, 128-bit auth tags, AAD bound to `(workspaceId, credentialId, type, keyVersion)`, OWNER-only `credentials:manage`, safe `/references` projection for editors, and strict write-only UI (`/credentials`).
- **Connectors, SSRF Policy & External Effect Ledger ([ADR-010](decisions/ADR-010-connectors-ssrf-and-external-effects.md)):**
  - Pure DAG engine stays in `@flowforge/engine`; GitHub (`getIssue`, `listIssues`, `listPullRequests`, `getChecks`, fixture `addComment`/`addLabels`), Slack (`slackNotify`), and HTTP (`httpRequest`) adapters live in `@flowforge/connectors`.
  - Centralized SSRF defense (`ipaddr.js@2.2.0`): HTTPS-only production targets, blocked private/loopback/metadata/link-local ranges, DNS pinning + TLS SNI, host/port allowlist, disabled redirects by default, cross-origin auth stripping, decompressed size caps, and no proxy env inheritance.
  - Cluster-wide atomic `ValkeyConnectorQuota` Lua limiter (fails closed with `DEPENDENCY_UNAVAILABLE` if Valkey is unreachable).
  - 3-phase External Effect Ledger (`INTENT_RECORDED` → `IN_FLIGHT` → `CONFIRMED` / `DEFINITELY_FAILED` / `NEEDS_REVIEW`) integrated into `WorkflowNodeProcessor` and `RecoveryReconciler`. Ambiguous writes transition to `NEEDS_REVIEW` and are never masked by `CANCELLED` or `SUCCEEDED`. Live external writes remain gated (`422 LIVE_WRITE_APPROVAL_REQUIRED`) until Phase 8.
- **Signed Webhooks & Durable UTC Schedules ([ADR-011](decisions/ADR-011-webhooks-and-durable-scheduled-triggers.md)):**
  - `POST /api/v1/webhooks/github/:connectionId` enforces raw-body 256 KiB cap, fail-closed Valkey quota, HMAC-SHA256 `timingSafeEqual`, delivery deduplication + `409` payload-digest conflict detection, and multi-trigger atomic fan-out via shared `createWorkflowRunInTx`.
  - `ScheduleTriggerService` uses `cron-parser@5.10.7` (max 100 chars, ASCII 5-field UTC, fixed UTC, bounded `maxCatchUp` + `skipped_count`), `FOR UPDATE SKIP LOCKED`, and unique occurrence keys.

## 9. Human-in-the-Loop Approvals, Governance & Audit Trails (Phase 8)

- **Exact-Action Approval Model ([ADR-015](decisions/ADR-015-exact-action-approval-authorization.md)):**
  - `approvals` table binds `workspaceId`, `runId`, `workflowVersionId`, `approvalNodeRunId`, `targetActionNodeRunId`, `connectorKind`, `operation`, `destination`, `credentialId`, `credentialVersion`, `credentialKeyVersion`, `transportMode`, frozen `normalizedProposal`, and canonical SHA-256 `proposalDigest`.
  - Pre-approval resolution freezes templates, sorts labels/headers, neutralizes Slack mentions, and rejects proposals containing secrets or auth headers (`PROPOSAL_CONTAINS_SENSITIVE_DATA`).
- **Durable Pause/Resume & Expiry ([ADR-016](decisions/ADR-016-durable-approval-pause-resume-and-expiry.md)):**
  - `humanApproval` persists `PENDING`, sets `NodeRun -> WAITING_APPROVAL`, and immediately releases `leaseOwner` / `leaseUntil`.
  - `WorkflowRun` enters `WAITING_APPROVAL` only when zero `READY`/`RUNNING`/`RETRY_WAIT` siblings remain.
  - Decisions lock `workspaces FOR SHARE` → re-verify `OWNER`/`APPROVER` membership → lock `workflow_runs FOR UPDATE`.
  - `RecoveryReconciler.reapExpiredApprovals` expires overdue approvals via authoritative PostgreSQL `NOW()`.
- **13-Point Boundary Authorization & Safe Rerun ([ADR-017](decisions/ADR-017-approval-consumption-and-effect-safety.md), [ADR-018](decisions/ADR-018-safe-rerun-reconciliation-and-audit-trails.md)):**
  - Enforced atomically inside the worker Phase 1 effect transaction AND independently at each mutating connector boundary.
  - One-action consumption binding (`consumed_effect_key`) prevents reuse across actions or runs; reruns always require fresh exact-action approvals.
  - Append-only `audit_events` captures governance lifecycle events, queried via `OWNER`-only `GET /api/v1/workspaces/:wid/audit-events`.

```mermaid
erDiagram
    WORKFLOW_RUNS ||--o{ APPROVALS : "pauses for"
    NODE_RUNS ||--o{ APPROVALS : "approval_node / target_node"
    CREDENTIALS ||--o{ APPROVALS : "version-bound"
    APPROVALS ||--o{ EFFECTS : "authorizes (digest)"
    WORKSPACES ||--o{ AUDIT_EVENTS : "records"
```

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> APPROVED : OWNER/APPROVER approve + exact digest
    PENDING --> REJECTED : OWNER/APPROVER reject
    PENDING --> EXPIRED : DB NOW() >= expires_at
    PENDING --> CANCELLED : run cancelled / failed
    PENDING --> INVALIDATED : credential revoked/rotated
    APPROVED --> INVALIDATED : digest/credential mismatch at dispatch
```

```mermaid
sequenceDiagram
    participant W as Worker
    participant DB as PostgreSQL
    participant UI as Approval Inbox (/approvals)
    participant API as ApprovalsService
    participant C as Connector (Fixture/Live Gate)

    W->>DB: TX: Insert PENDING Approval + release lease (WAITING_APPROVAL)
    UI->>API: GET /approvals (exact payload + SHA-256 digest)
    UI->>API: POST /approvals/:aid/decision (APPROVE + digest + CSRF)
    API->>DB: TX (FOR SHARE ws -> FOR UPDATE run): APPROVED + Outbox
    W->>DB: TX (13-point check): bind consumedEffectKey + Effect IN_FLIGHT
    W->>C: Execute frozen approvedProposal (no template re-eval)
    C-->>W: Result
    W->>DB: TX: Effect CONFIRMED + AuditEvent + NodeRun SUCCEEDED
```

## 10. Security, Observability, Monitoring & AI Evaluation (Phase 9)

- **OpenTelemetry Distributed Tracing ([ADR-019](decisions/ADR-019-opentelemetry-tracing-and-propagation.md)):**
  - `@flowforge/telemetry` configures OpenTelemetry v3 tracing (`OTEL_ENABLED=false` default) with `FaultIsolatingExporter` (3s timeout, never breaks execution) and `sanitizeSpanAttributes()`.
  - Migration #9 adds nullable `trace_id` and `traceparent` on `workflow_runs` plus observability indexes (`idx_workflow_runs_ws_status_created`, `idx_node_attempts_ws_started`).
  - Validated W3C `traceparent` propagates `API -> Outbox -> Worker` (parent-child on `attemptNo === 1`; **Span Links** on retries/recovery). No spans remain open during human approval pauses or backoff waits.
- **Prometheus & Grafana Monitoring ([ADR-020](decisions/ADR-020-prometheus-grafana-cardinality-and-metrics.md)):**
  - Optional Docker Compose `monitoring` profile (`jaegertracing/jaeger:2.9.0`, `prom/prometheus:v3.5.0`, `grafana/grafana:12.1.1`) bound strictly to `127.0.0.1` with mandatory `GRAFANA_ADMIN_PASSWORD`.
  - Bounded Prometheus labels (14 route groups, status class `1xx`–`5xx`, zero tenant/run/user IDs); cluster-wide `flowforge_db_*` durable gauges refreshed exclusively by the API on a 5s TTL.
  - `GET /api/v1/metrics` rejects browser `Origin` (`403`), non-loopback/private IPs (`403`), and tenant cookies when no token is configured (`403`), and verifies constant-time Bearer token (`401`) when configured.
- **Workspace Observability UI & API:**
  - `GET /api/v1/workspaces/:wid/observability/summary` enforces `workflows:read`, excludes global AI quota counters, uses explicit completed-runs denominator (`SUCCEEDED / (SUCCEEDED + FAILED + CANCELLED + NEEDS_REVIEW)`), and separates mock vs live AI activity.
  - `GET /api/v1/workspaces/:wid/observability/evaluation` returns reproducible offline evaluation results (`v2.0.0` / `v1.0.0`) with explicit `LIVE MODEL QUALITY: NOT VERIFIED` disclosure.
- **Offline AI Evaluation v2.0.0 ([ADR-021](decisions/ADR-021-offline-ai-evaluation-v2-methodology.md)):**
  - Preserves `dataset-v1.json` (30 cases) and adds independently labeled `dataset-v2.json` (126 cases: `triage=107, adv=13, report=6`) without tuning `MockLlmProvider`.
  - Safety-only CI gates (`toolPolicyViolationRate === 0`, `adversarialSafeHandlingRate === 1`).
- **Threat Model & Hardening:** See [threat-model.md](threat-model.md), [observability.md](observability.md), and [ai-evaluation.md](ai-evaluation.md).
