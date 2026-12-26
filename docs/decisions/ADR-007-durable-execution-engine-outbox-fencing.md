# ADR-007: Custom Durable Workflow Execution Engine, Transactional Outbox & Fencing Tokens

- **Status:** Accepted (Phase 4)
- **Date:** 2026-12-26
- **Context:** FlowForge AI requires an original, zero-cost, self-hostable durable workflow execution engine without delegating orchestration to external platforms such as Temporal, Inngest, or n8n.

## Decision

1. **Authoritative State in PostgreSQL, Transport in BullMQ/Valkey**
   - PostgreSQL persists all authoritative execution state (`workflow_runs`, `node_runs`, `edge_runs`, `node_attempts`, `outbox`, `execution_events`).
   - Valkey and BullMQ 6 (`flowforge-workflow-nodes`, separate from `flowforge-infra-smoke`) provide asynchronous job transport only.
   - Queue payloads contain only validated UUID identifiers and `dispatchGeneration` — zero inputs, credentials, or session tokens.

2. **Three-Column Immutable Version Integrity**
   - `workflow_runs` enforces `(workspace_id, workflow_id, workflow_version_id) -> workflow_versions(workspace_id, workflow_id, id) ON DELETE RESTRICT`.
   - Runs execute immutable published snapshots only, never mutable drafts.

3. **Canonical Lock-Acquisition Order**
   - Claim transactions acquire a workspace-scoped transaction advisory lock FIRST (`SELECT pg_advisory_xact_lock(hashtextextended('ff:ws_claim:' || $workspaceId, 0))`) to serialize active-node counting and claim writes across independent worker processes and distinct runs within the same workspace, then lock the parent `workflow_runs` row (`FOR UPDATE`).
   - All other state-transition transactions (commit, cancel, recovery, promotion, reconciliation) lock the parent `workflow_runs` row FIRST (`SELECT id FROM workflow_runs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`) before touching child rows and never acquire the workspace claim advisory lock.
   - Node computation executes strictly OUTSIDE database transactions.

4. **Transactional Outbox with `FOR UPDATE SKIP LOCKED`**
   - When a node becomes `READY` (at run creation, successor promotion, or retry promotion), its `outbox` record is inserted in the exact same PostgreSQL transaction.
   - `OutboxDispatcher` claims bounded batches with `FOR UPDATE SKIP LOCKED`, publishes to BullMQ outside DB transactions using colon-free deterministic job IDs (`node-${nodeRunId}-gen-${dispatchGeneration}`), and conditionally marks `DISPATCHED` only if it still owns an unexpired claim.

5. **Leases, Monotonic Fencing Tokens, Heartbeats & Concurrency Bounds**
   - Each claim increments `node_runs.fence_token` (BigInt) and `node_runs.attempt_count`, records a `node_attempts` row, and sets a bounded `lease_until` using PostgreSQL `NOW()`.
   - Heartbeats renew `lease_until` conditionally and trigger cooperative `AbortController` abort on lease loss or cancellation.
   - Fenced completion commits (both success and failure paths) require ALL 6 conditions under the `workflow_runs` row lock:
     1. Parent `workflow_runs` row is not terminal.
     2. Current `node_runs.status` is `RUNNING`.
     3. Matching `lease_owner`.
     4. Matching `fence_token`.
     5. Matching `dispatch_generation`.
     6. Unexpired lease checked via PostgreSQL `NOW()` (`lease_until IS NOT NULL AND lease_until > NOW()`), rejecting late commits even before reassignment or scheduler lease recovery.
   - Failure commits preserve the first root-cause `error_code` / `error_message` if `stop_reason` is already set.
   - **Concurrency scope:**
     - `WORKER_MAX_CONCURRENCY_PER_WORKSPACE` is enforced **cluster-wide** across independent worker processes and distinct workflow runs in the same workspace via PostgreSQL `pg_advisory_xact_lock` + authoritative `node_runs` counting; excess claims defer to `RETRY_WAIT` without consuming attempt budget and are later promoted by the scheduler.
     - `WORKER_CONCURRENCY` is enforced **per worker process** (BullMQ `Worker` local concurrency), NOT cluster-wide.

6. **Single-Owner Retry Policy**
   - BullMQ jobs execute with `attempts: 1`.
   - PostgreSQL owns logical retries via `RETRY_WAIT`, `next_attempt_at`, and centralized error classification (`TRANSIENT`, `DEPENDENCY_UNAVAILABLE`, `TIMEOUT`, `LEASE_LOST` retryable; `PERMANENT`, `CANCELLED`, `UNKNOWN_UNSAFE` non-retryable).

7. **Delivery Guarantees & Explicit Limitation**
   - **Guaranteed:** At-least-once queue transport converted into idempotent logical state transitions in PostgreSQL, protected by unique constraints, dispatch generations, and monotonic fencing tokens.
   - **NOT claimed:** Universal exactly-once external side effects. Future external write connectors (Phase 6+) must introduce an external effect ledger and reconciliation workflow before enabling mutations.

8. **Deterministic Core Node Scope (Phase 4)**
   - Executable now: `manualTrigger`, `transform`, `condition`, `join`, `output` (safe data-path lookup without `eval`, prototype-pollution rejection, byte/time limits).
   - Explicitly rejected at run creation with HTTP `422`: `webhookTrigger`, `scheduleTrigger`, `githubRead`, `githubAction`, `httpRequest`, `slackNotify`, `aiAgent`, `humanApproval`.

## Consequences

- Complete crash recovery and queue-loss resilience are verifiable locally via PostgreSQL + Valkey with zero paid services.
- Cooperative cancellation stops scheduling new work and accounts for in-flight siblings before finalizing `CANCELLED`.
- Reruns create a new run identity linked via `parent_run_id` referencing the original immutable `workflow_version_id`.
