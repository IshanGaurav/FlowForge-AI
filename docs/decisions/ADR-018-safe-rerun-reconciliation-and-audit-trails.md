# ADR-018: Safe Rerun, Read-Only Reconciliation & Append-Only Audit Trails

- **Status:** Accepted (Phase 8)
- **Date:** 2026-12-27

## Context

Operators investigating failed, rejected, or `NEEDS_REVIEW` executions need clear separation between inspecting history, checking ambiguous external outcomes, and re-executing a workflow—without bypassing governance approvals or mutating historical audit records.

## Decision

1. **Three Distinct Operations:**
   - **Historical Inspection:** Reads PostgreSQL snapshots (`workflow_runs`, `node_runs`, `node_attempts`, `agent_steps`, `effects`, `approvals`, `execution_events`) with zero external calls.
   - **Read-Only Effect Reconciliation:** Queries the external provider using deterministic correlation markers without ever resending a mutation. No **Force Resend** bypass exists.
   - **Safe Rerun:** Creates a brand-new `WorkflowRun` pinned to the original immutable `workflowVersionId`. Never inherits previous `Approval` records, consumption state, or `Effect` rows—any governed mutation requires fresh exact-action approval.
2. **Append-Only Workspace Audit Trail:** All governance transitions (`approval.requested`, `approval.approved`, `approval.rejected`, `approval.expired`, `approval.cancelled`, `approval.invalidated`, `approval.unauthorized_attempt`, `effect.authorization_accepted`, `effect.authorization_denied`, `effect.submitted`, `effect.confirmed`, `effect.needs_review`, `effect.reconciled`, `workflow_run.rerun_created`) are persisted in `audit_events` with sanitized metadata and queried via `OWNER`-only `GET /api/v1/workspaces/:wid/audit-events`.
3. **Honest Scope:** `audit_events` is append-only through normal application APIs; FlowForge AI does **not** claim cryptographic tamper-proof WORM logging or deterministic replay of nondeterministic LLMs/external APIs.

## Consequences

- Operators can safely debug and reconcile ambiguous outcomes without risking duplicate mutations.
- Reruns preserve full governance accountability.
