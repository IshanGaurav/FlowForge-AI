# ADR-011: Signed Webhooks and Durable UTC Scheduled Triggers

- **Status:** Accepted (Phase 6)
- **Date:** 2026-12-27

## Context

FlowForge AI needs event-driven GitHub webhooks and cron-based scheduled executions that remain idempotent, multi-tenant isolated, resilient to scheduler downtime, and bound to immutable published workflow versions — using the exact same atomic PostgreSQL run initializer as manual executions.

## Decision

1. **Shared Atomic Run Initializer (`createWorkflowRunInTx`):** Extracted into `packages/database/src/run-initializer.ts` so manual runs, GitHub webhooks, and scheduled triggers all atomically insert `workflow_runs`, `node_runs`, `edge_runs`, initial `outbox` row, and `execution_events` inside one transaction without depending on Valkey/BullMQ availability.
2. **Signed GitHub Webhooks (`POST /api/v1/webhooks/github/:connectionId`):**
   - Captures exact raw HTTP request body (`rawBody: true` in NestJS) capped at `256 KiB` (`413`).
   - Enforces fail-closed Valkey rate limiting before decryption.
   - Verifies `X-Hub-Signature-256` HMAC-SHA256 using `crypto.timingSafeEqual` against the JIT-decrypted `GITHUB_WEBHOOK_SECRET`.
   - Deduplicates `(workspace_id, source, connection_id, external_delivery_id)` in `webhook_deliveries`; identical payloads return `200 duplicate`, while mismatched SHA-256 payload digests return `409 Conflict`.
   - Evaluates connection metadata (`allowedRepos`, `installationId`) and fans out atomically to every enabled matching trigger pinned to a published `workflowVersionId`.
3. **Durable UTC Cron Schedules (`ScheduleTriggerService`):**
   - Uses `cron-parser@5.10.7` with strict bounds in `packages/engine/src/cron.ts` (max 100 chars, restricted ASCII charset, exactly 5 fields, fixed UTC timezone, no sub-minute schedules, max 500 scan steps).
   - Claims due triggers using `FOR UPDATE SKIP LOCKED` inside short transactions.
   - Bounded missed-occurrence catch-up (`maxCatchUp` 0–5): runs at most the most recent `maxCatchUp + 1` missed slots and records the remainder in `skipped_count`.
   - Deduplicates runs via partial unique index `uq_workflow_runs_trigger_occurrence` on `(workspace_id, trigger_id, trigger_occurrence_key)`.
   - Auto-disables triggers whose parent workflow is archived.

```mermaid
flowchart TD
    GH["GitHub Webhook Delivery"] -->|"Raw Body + X-Hub-Signature-256"| WH["WebhooksController"]
    WH -->|"1. Fail-Closed Quota"| VK["Valkey"]
    WH -->|"2. HMAC timingSafeEqual"| Vault["CredentialCipher"]
    WH -->|"3. Dedupe / Conflict Check"| Deliv["webhook_deliveries"]
    Deliv -->|"4. Match Enabled Triggers"| Tx["createWorkflowRunInTx (Atomic PG TX)"]
    Cron["ScheduleTriggerService"] -->|"FOR UPDATE SKIP LOCKED"| Trig["triggers (UTC next_due_at)"]
    Trig -->|"Bounded Catch-up + Occurrence Key"| Tx
    Tx --> Outbox["outbox -> Scheduler -> BullMQ -> Worker"]
```

```mermaid
sequenceDiagram
    participant S1 as Scheduler A
    participant S2 as Scheduler B
    participant DB as PostgreSQL

    par Concurrent poll tick
        S1->>DB: SELECT ... FOR UPDATE SKIP LOCKED (trigger T1)
        S2->>DB: SELECT ... FOR UPDATE SKIP LOCKED (trigger T1)
    end
    DB-->>S1: Locks T1
    DB-->>S2: 0 rows (skipped cleanly)
    S1->>DB: collectDueUtcOccurrences(bounded maxCatchUp)
    S1->>DB: createWorkflowRunInTx (unique occurrence key)
    S1->>DB: Update nextDueAt, lastTriggeredAt, skippedCount
    DB-->>S1: Commit
```

## Consequences

- Webhook replays never duplicate runs, and tampered deliveries sharing an ID are rejected with `409`.
- Multiple scheduler replicas safely share trigger evaluation with zero duplicate occurrences.
- Prolonged downtime never unleashes an unbounded backlog of stale scheduled runs.
