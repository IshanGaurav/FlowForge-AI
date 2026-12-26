# ADR-010: Connector Architecture, SSRF Defense, and Durable External Effect Ledger

- **Status:** Accepted (Phase 6)
- **Date:** 2026-12-27

## Context

Workflows must execute read-only and side-effecting external integrations safely without turning FlowForge AI into an open SSRF proxy, leaking credentials, exceeding rate quotas, or duplicating side effects after worker crashes.

## Decision

1. **Pure Engine / Connector Separation:** Keep `packages/engine` pure. Place GitHub (`getIssue`, `listIssues`, `listPullRequests`, `getChecks`, `addComment`, `addLabels`), Slack (`slackNotify`), and HTTP (`httpRequest`) adapters under `packages/connectors`.
2. **Explicit Fixture vs Live Transport:** Fixture credentials (`isFixture: true`) route exclusively to server-injected deterministic fixture providers and stamp outputs with `fixtureMode: true`. Live credentials never silently fall back to fixtures. Real live external writes remain gated with HTTP `422` (`LIVE_WRITE_APPROVAL_REQUIRED`) until Phase 8 human approval workflows.
3. **Centralized SSRF Policy (`ssrf-policy.ts`):** Uses `ipaddr.js@2.2.0` to validate resolved IPs against loopback, RFC1918 private, link-local, metadata, multicast, and reserved ranges; enforces HTTPS-only production targets, host/port allowlists, DNS pinning with TLS SNI, disabled redirects by default, cross-origin auth header stripping, decompressed body caps, and no proxy environment inheritance.
4. **Cluster-Wide Atomic Quotas:** `ValkeyConnectorQuota` executes a single atomic Lua script enforcing both per-workspace and global fixed-window quotas across independent worker processes, failing closed (`DEPENDENCY_UNAVAILABLE`) if Valkey is unreachable.
5. **3-Phase External Effect Ledger (`effects` table):** Side-effecting actions persist a unique `(workspace_id, logical_effect_key)` bound to a canonical `request_digest`.
   - Phase 1 (locked DB TX): record `INTENT_RECORDED` → `IN_FLIGHT` under `workflow_runs FOR UPDATE`.
   - Phase 2 (outside DB TX): execute external provider call.
   - Phase 3 (fenced commit TX): transition `CONFIRMED` atomically with `NodeRun = SUCCEEDED`. On `UNKNOWN_UNSAFE`/`TIMEOUT`, transition to `NEEDS_REVIEW` (never masked by `CANCELLED` or `SUCCEEDED`). On `LEASE_LOST`, leave `IN_FLIGHT` for scheduler read-only reconciliation.

```mermaid
stateDiagram-v2
    [*] --> INTENT_RECORDED: Phase 1 (Locked TX)
    INTENT_RECORDED --> IN_FLIGHT: Mark sent_at before network call
    IN_FLIGHT --> CONFIRMED: Provider confirmed or read-only reconcile matched
    IN_FLIGHT --> DEFINITELY_FAILED: Clean pre-write failure or reconcile not_found
    IN_FLIGHT --> NEEDS_REVIEW: Timeout, ambiguous response, or reconcile uncertain
    DEFINITELY_FAILED --> IN_FLIGHT: Eligible retry attempt
    CONFIRMED --> [*]
    NEEDS_REVIEW --> [*]
```

```mermaid
sequenceDiagram
    participant W as Worker
    participant DB as PostgreSQL
    participant Ext as External Provider (or Fixture)
    participant S as Scheduler RecoveryReconciler

    W->>DB: Phase 1: Lock run, INTENT_RECORDED -> IN_FLIGHT
    W->>Ext: Phase 2: POST side effect (with logicalEffectKey marker)
    Ext-->>W: 201 Created
    Note over W: SIGKILL before Phase 3 commit!
    Note over DB: Lease expires (DB NOW())
    S->>Ext: Read-only lookup by logicalEffectKey (NO resend)
    alt Found externally
        Ext-->>S: confirmed (externalRef)
        S->>DB: Effect=CONFIRMED, NodeRun=SUCCEEDED, bump fenceToken, advance DAG
    else Uncertain / unconfirmable
        Ext-->>S: uncertain
        S->>DB: Effect=NEEDS_REVIEW, NodeRun=NEEDS_REVIEW, Run=NEEDS_REVIEW
    else Confirmed absent
        Ext-->>S: not_found
        S->>DB: Effect=DEFINITELY_FAILED, schedule normal retry budget
    end
```

## Consequences

- External side effects are never blindly resent after ambiguous failures or worker crashes.
- Live external writes remain strictly disabled until Phase 8 exact-action approval workflows are delivered.
- Global/workspace quotas stay atomic across multi-worker deployments and fail closed when Valkey is down.
