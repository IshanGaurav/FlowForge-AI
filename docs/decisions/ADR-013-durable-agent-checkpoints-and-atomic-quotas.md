# ADR-013: Durable Agent Checkpoints & Atomic PostgreSQL Quota Reservations

- **Status:** Accepted (Phase 7)
- **Date:** 2026-12-27

## Context

`aiAgent` nodes execute bounded multi-step loops (`maxSteps` 1–10) that interleave LLM calls with read-only MCP tool invocations. Holding a PostgreSQL transaction open during external network/subprocess I/O would exhaust DB connections and stall other workers. Conversely, without durable checkpoints and atomic pre-call quota reservations, a worker crash could repeat completed steps or concurrent workers could oversubscribe hourly workspace/global token limits.

## Decision

1. **Incremental Schema Extension (Migration #7):**
   - `workspace_ai_policies`: owner-controlled enabled providers, allowed models, allowed MCP tools, hourly request/token limits, per-run token limit, `maxStepsPerAgent` (1–10), and `maxToolCallsPerAgent` (0–10).
   - `agent_steps`: unique `(node_run_id, step_index)` checkpoint table with composite tenant FKs `(workspace_id, run_id)` and `(workspace_id, run_id, node_run_id)`, recording `MODEL_CALL`, `TOOL_CALL`, `FINAL_OUTPUT`, and `RECOVERY` states, sanitized payloads, actual provider/model, `is_mock`, token usage, and `fence_token`.
   - `usage_reservations`: unique `(workspace_id, logical_call_key)` ledger tracking `RESERVED`, `SETTLED`, `SETTLED_UNKNOWN`, and `RELEASED` statuses per UTC hourly window.
2. **Short Fenced Transactions, Zero Locks During I/O:**
   - Every durable write verifies `node_runs.status = 'RUNNING'`, matching `lease_owner`, matching `fence_token`, and PostgreSQL `lease_until > NOW()`.
   - Model calls and MCP tool calls execute strictly **outside** database transactions.
3. **Checkpoint Resume on Recovery:**
   - A surviving worker loads ordered `agent_steps` for the node run and reconstructs prior `COMPLETED` model/tool observations without repeating confirmed steps.
   - Any prior `STARTED` step left behind by a crashed worker transitions to `UNCERTAIN`, and its `RESERVED` quota row settles conservatively as `SETTLED_UNKNOWN`.
4. **Canonical Lock Order for Atomic Quotas:**
   - `lockGlobalAiQuota(tx)` → `lockWorkspaceAiQuota(tx, workspaceId)` via `pg_advisory_xact_lock` before summing active rows (`RESERVED`, `SETTLED`, `SETTLED_UNKNOWN`).
   - Unknown outcomes (crash/timeout/disconnect after send) **retain** `reserved_tokens` rather than resetting usage to `0`.
   - Scheduler runs `reconcileAbandonedUsageReservations()` alongside lease recovery.

## Execution & Reservation Sequence

```mermaid
sequenceDiagram
  participant W as Worker (DurableAgentRunner)
  participant DB as PostgreSQL
  participant LLM as LLM Provider / Mock
  participant MCP as flowforge-ops MCP (stdio)

  W->>DB: Load completed AgentStep checkpoints
  W->>DB: lockGlobal -> lockWorkspace + reserve UsageReservation (RESERVED)
  W->>DB: Fenced write AgentStep (STARTED)
  W->>LLM: Invoke model (OUTSIDE DB tx)
  LLM-->>W: Response + token usage (or error)
  W->>DB: Settle UsageReservation (SETTLED or SETTLED_UNKNOWN)
  W->>DB: Fenced write AgentStep (COMPLETED) + execution_event
  opt Tool call requested
    W->>DB: Fenced write Tool AgentStep (STARTED)
    W->>MCP: callTool (OUTSIDE DB tx, Zod validated)
    MCP-->>W: Bounded sanitized result
    W->>DB: Fenced write Tool AgentStep (COMPLETED)
  end
  W->>DB: Validate Zod output + policy -> FINAL_OUTPUT
```

## Consequences

- Concurrent workers cannot oversubscribe hourly global, workspace, or per-run token budgets.
- Crashed workers resume from durable checkpoints without duplicating confirmed model or read-only tool steps.
- We do **not** claim exactly-once external provider billing if a process crashes mid-HTTP-call; ambiguous calls are recorded transparently as `UNCERTAIN` / `SETTLED_UNKNOWN`.
