# ADR-016: Durable Approval Pause/Resume, Locking Order & Expiry

- **Status:** Accepted (Phase 8)
- **Date:** 2026-12-27

## Context

Human approvals may remain open for minutes or days (`5–10080` minutes). Holding a worker process, BullMQ job, active execution lease, or PostgreSQL transaction open while awaiting human input wastes compute, risks deadlocks, and loses pending state on restarts.

## Decision

1. **Zero-Lease Durable Pause:** When a worker processes a `humanApproval` node, it persists the `Approval` row (`PENDING`), transitions `NodeRun -> WAITING_APPROVAL`, clears `leaseOwner` and `leaseUntil`, and marks the claim `NodeAttempt -> SUCCEEDED` in a single fenced PostgreSQL transaction. The worker returns immediately.
2. **Parallel Branch Progression:** `evaluateWorkflowRunNonTerminalStatus` transitions `WorkflowRun -> WAITING_APPROVAL` **only** when zero `READY`, `RUNNING`, or `RETRY_WAIT` nodes remain. Independent parallel branches continue executing normally.
3. **Canonical Lock Order for Decisions:** `POST /api/v1/workspaces/:wid/approvals/:aid/decision` acquires:
   - Level 1: `SELECT id FROM workspaces WHERE id = $wid FOR SHARE` (serializing against concurrent role-revocation/demotion mutations using `FOR UPDATE`).
   - Level 2: Re-verify reviewer `Membership` still grants `approvals:decide` (`OWNER` or `APPROVER`).
   - Level 3: `lockWorkflowRunForUpdate(tx, wid, runId)`.
4. **Authoritative DB-Time Expiry:** The scheduler runs `RecoveryReconciler.reapExpiredApprovals` against PostgreSQL `NOW()`. Overdue `PENDING` approvals transition to `EXPIRED` and halt dependent work; decision endpoints also check DB `NOW()` before accepting decisions.
5. **Rejection Semantics:** Configurable per node: `fail_run` (default) stops scheduling new work and fails the run once running siblings drain; `skip_target` marks outgoing edges `INACTIVE`, propagates `SKIPPED` to the target branch, and unblocks parallel `join` nodes without deadlock.

## Consequences

- Pending approvals survive worker, API, scheduler, Valkey, and full local restarts.
- Races between approve/reject, approve/expire, approve/cancel, and approve/role-revocation resolve deterministically with exactly one winning outcome.
