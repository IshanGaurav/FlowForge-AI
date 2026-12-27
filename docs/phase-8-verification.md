# FlowForge AI — Phase 8 Verification & Final Acceptance Report

**Date:** 2026-12-27
**Baseline Commit:** `657263f` (branch `main`, Phase 7 & 7.1 complete)
**Uncommitted Status:** Phase 8 edits remain uncommitted; **GitHub Actions CI has NOT yet run on these uncommitted changes.**
**Total Additional Financial Expenditure:** **INR 0**
**LIVE MODEL QUALITY:** **NOT VERIFIED** (offline deterministic `mock` provider only; `AI_HOSTED_PROVIDERS_ENABLED=false` and `OLLAMA_ENABLED=false` defaults)
**LIVE EXTERNAL MUTATIONS:** **NOT VERIFIED** (`CONNECTOR_LIVE_WRITES_ENABLED=false` in `.env` and CI; live-write connector path verified strictly via in-process controlled spy transport with zero real network mutations)

---

## 1. Architecture, Schema & Governance Diagrams

### ER Diagram (Phase 8 Additions)

```mermaid
erDiagram
    WORKFLOW_RUNS ||--o{ APPROVALS : "pauses for"
    NODE_RUNS ||--o{ APPROVALS : "approval_node / target_node"
    CREDENTIALS ||--o{ APPROVALS : "version-bound (secret_version)"
    APPROVALS ||--o{ EFFECTS : "authorizes (digest + grant)"
    WORKSPACES ||--o{ AUDIT_EVENTS : "records"
```

### Approval State Machine

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> APPROVED : OWNER/APPROVER approve + exact digest
    PENDING --> REJECTED : OWNER/APPROVER reject
    PENDING --> EXPIRED : DB NOW() >= expires_at
    PENDING --> CANCELLED : run cancelled / failed
    PENDING --> INVALIDATED : credential revoked/rotated
    APPROVED --> INVALIDATED : policy/scope/expiry/archive/digest mismatch before first send
```

- Original decision metadata (`decision`, `decided_by_user_id`, `decided_at`) is preserved immutably when an `APPROVED` record transitions to `INVALIDATED`.
- Terminal states (`REJECTED`, `EXPIRED`, `CANCELLED`, `INVALIDATED`) have zero outgoing transitions.

### Exact-Action Approval Sequence

```mermaid
sequenceDiagram
    participant W as Worker
    participant DB as PostgreSQL
    participant UI as Approval Inbox (/approvals)
    participant API as ApprovalsService
    participant C as Connector Boundary

    W->>DB: TX: Insert PENDING Approval + release lease (WAITING_APPROVAL)
    UI->>API: GET /api/v1/workspaces/:wid/approvals
    UI->>API: POST /api/v1/workspaces/:wid/approvals/:aid/decision (digest + CSRF)
    API->>DB: TX (FOR SHARE workspace -> FOR UPDATE run): APPROVED + Outbox
    W->>DB: TX (Phase 1, pre-decrypt): verify policy/cred/scope/expiry/digest, bind consumedEffectKey, Effect IN_FLIGHT, audit effect.authorization_accepted + effect.intent_created
    W->>DB: Mint single-use WeakMap ConnectorAuthorizationGrant
    W->>W: Decrypt credential JIT + audit effect.submitted
    W->>C: Execute with non-forgeable grant & frozen proposal
    C-->>W: Result
    W->>DB: TX (Phase 3): Effect CONFIRMED + audit effect.confirmed + NodeRun SUCCEEDED
```

---

## 2. Canonical Locking Order, Linearization Points & Post-Decision Role Policy

- **Decision transaction:** `SELECT id FROM workspaces WHERE id = $wid FOR SHARE` -> re-verify `OWNER`/`APPROVER` membership -> `lockWorkflowRunForUpdate(tx, wid, runId)`.
- **Six Concurrency Races & Linearization Points:**
  1. **APPROVE vs REJECT:** Serialized on `workflow_runs FOR UPDATE`. First commit wins (`200`), second sees non-`PENDING` state (`409`); exactly one `approval.approved` or `approval.rejected` audit row is persisted.
  2. **APPROVE vs EXPIRE (`reapExpiredApprovals`):** Serialized on `workflow_runs FOR UPDATE` using authoritative PostgreSQL `NOW()`. If overdue when decided, `decideApproval` commits `EXPIRED` and returns `409`; target action never becomes `READY`.
  3. **APPROVE vs CANCEL:** Serialized on `workflow_runs FOR UPDATE`. Cancellation flips `PENDING` approvals to `CANCELLED`; subsequent decision returns `409`; zero orphaned `READY` or `WAITING_APPROVAL` nodes remain.
  4. **Concurrent Reviewer Role Revocation vs Decision:** `decideApproval` acquires `workspaces FOR SHARE` before reading `memberships`, while `WorkspacesService.updateMemberRole` acquires `workspaces FOR UPDATE`. Decisions before demotion commit validly (`200`); decisions after demotion fail with `403` and audit `approval.unauthorized_attempt`.
  5. **Cancellation vs Effect Dispatch:** Serialized on `workflow_runs FOR UPDATE` in Worker Phase 1 TX. If cancel wins before `IN_FLIGHT`, target is `CANCELLED` with zero effects; if `IN_FLIGHT` already committed, outcome is truthfully preserved as `CONFIRMED` or `NEEDS_REVIEW` (never masked as `CANCELLED`).
  6. **Duplicate Worker Authorization Attempts:** Serialized on `lockWorkspaceClaimSlot` + `workflow_runs FOR UPDATE` plus unique `(workspace_id, logical_effect_key)`. Exactly one worker claims, creates one `Effect`, consumes `consumedEffectKey`, and executes once (`['completed', 'skipped']`).
- **Post-Decision Reviewer Role Change Policy (`ADR-015`):** A decision validly committed while the reviewer held `OWNER` or `APPROVER` survives subsequent reviewer demotion or removal as immutable historical authorization. Regardless of that policy, current credential validity/version/scope, workflow archived state, connector live-write policy, approval expiry, cancellation state, and canonical digest integrity MUST all remain valid at the worker execution boundary.

---

## 3. Role & Permission Matrix (Approvals & Audit)

| Role       | `workflows:read` / View Approvals | `approvals:decide`  | `audit:read` | `workflows:execute` / Rerun |
| ---------- | --------------------------------- | ------------------- | ------------ | --------------------------- |
| `OWNER`    | Yes                               | Yes                 | Yes          | Yes                         |
| `APPROVER` | Yes                               | Yes                 | No (`403`)   | No (`403`)                  |
| `EDITOR`   | Yes                               | No (`403`, audited) | No (`403`)   | Yes                         |
| `VIEWER`   | Yes                               | No (`403`, audited) | No (`403`)   | No (`403`)                  |

---

## 4. Exact-Action Proposal Digest, Trust Boundary & Audit Lifecycle

- **Non-forgeable `ConnectorAuthorizationGrant` (`packages/connectors/src/authorization-grant.ts`):** Backed by a module-private, non-exported `WeakMap`. Plain forged objects, recomputed SHA-256 digests without a persisted DB approval, cross-run/cross-node grants, consumed replays, and fixture-to-live substitutions fail with `FORGED_AUTHORIZATION_GRANT`, `APPROVAL_BINDING_MISMATCH`, `APPROVAL_ALREADY_CONSUMED`, `APPROVAL_TRANSPORT_MISMATCH`, or `LIVE_WRITE_APPROVAL_REQUIRED` with zero outbound mutations.
- **Pre-approval resolution & secret blocking:** Templates are resolved, strings trimmed, URLs canonicalized, labels sorted/deduplicated, safe headers sorted, forbidden auth headers (`authorization`, `cookie`, `x-api-key`, `proxy-authorization`) rejected, Slack mentions neutralized, and recognizable secret patterns blocked with `PROPOSAL_CONTAINS_SENSITIVE_DATA`.
- **Distinct audit events:** `effect.authorization_accepted` (Phase 1 TX, governed), `effect.intent_created` (Phase 1 TX), `effect.submitted` (post-commit, immediately pre-transport after JIT credential decryption), `effect.confirmed` (Phase 3 / reconciliation confirm), and `effect.needs_review` (ambiguous failure / reconciliation uncertain).
- **Safe rerun:** Creates a new `WorkflowRun` pinned to the original immutable `workflowVersionId`. Never inherits prior `Approval` rows, `consumedEffectKey`, or `Effect` rows.
- **No Force Resend:** Manual reconciliation remains strictly read-only.

---

## 5. Six Defects Discovered & Fixed in Final Acceptance Review

1. **Forgeable `approvedProposal` on connector boundary (`packages/connectors`):** Replaced plain `approvedProposal` on `ConnectorExecutionContext` with non-forgeable `WeakMap`-backed single-use `ConnectorAuthorizationGrant`. Added optional `liveTransport` injection strictly for controlled spy testing.
2. **Pre-TX credential/policy checks skipped post-approval `INVALIDATED` transitions (`apps/worker/src/workflow-processor.ts`):** Deferred credential ciphertext decryption until strictly after Phase 1 TX commits (JIT secret isolation). Moved `allowLiveWrites`, `fixtureModeEnabled`, `workflow.archivedAt`, post-approval expiry (`expiresAt <= NOW()`), credential revoked/rotated/`keyVersion`/`isFixture`, and credential scope (`allowedRepos`/`allowedChannels`/`allowedHosts`) checks inside Phase 1 TX so `APPROVED -> INVALIDATED` preserves original decision history immutably.
3. **Multi-inbound-path DAG bypass risk (`packages/engine`, `apps/worker`, `apps/api`, `apps/scheduler`):** Added `buildApprovalTargetMap(definition)` and updated `resolveAfterNodeSuccess` / `resolveAfterApprovalSkipped` so a target mutation never becomes `READY` before its governing approval succeeds, and a `SKIPPED`/`FAILED`/`CANCELLED` approval forcibly skips its bound target even when parallel inbound edges are `ACTIVE` while allowing downstream joins to finish without deadlock.
4. **Conflated audit events (`apps/worker`, `apps/scheduler`):** Split `effect.intent_created` (Phase 1 TX) from `effect.submitted` (post-commit pre-transport), and added `effect.confirmed` and `effect.needs_review` `AuditEvent` records to worker cancellation commits and scheduler `reapExpiredWorkerLeases` recovery.
5. **Broadly delayed E2E console listener (`e2e/phase8-approvals-governance.spec.ts`):** Attached strict `console`, `response`, and `pageerror` monitors BEFORE navigation on all three browser contexts (`owner`, `approver`, `editor`), explicitly classifying only the expected unauthenticated pre-login `GET /api/v1/auth/me` `401`, and added XSS escaping verification in `/approvals`.
6. **Delivery-guarantee & reviewer-removal wording (`ADR-015`, `ADR-017`, `docs/phase-8-verification.md`):** Tightened wording to state explicitly that one stable logical effect intent and read-only reconciliation do **not** imply universal exactly-once or at-most-once remote delivery, and documented the post-decision reviewer removal policy.

_(Earlier Phase 8 implementation fixes preserved: double `api/v1` controller prefix, stale scheduler unit expectation, unbound `humanApproval` publish validation tests, and fixture spy capture.)_

---

## 6. Actual Final Child-Worker Crash Recovery Measurements

| Experiment                      | Command                               | Measured Values                                                                                                                                                                                                                                                                           | Exit Code |
| ------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| Phase 4 worker crash            | `pnpm test:crash-experiment`          | `leaseDurationMs=1200`, `killedChildPid=12016`, `recoveryDurationMs=2193`, `attempt1=LEASE_LOST(fence=1)`, `attempt2=SUCCEEDED(fence=2)`, `staleCommitRejected=true`                                                                                                                      | `0`       |
| Phase 6 effect crash A (GitHub) | `pnpm test:effect-crash-experiment`   | `outboundMutationRequests=1`, `providerRecordedMutations=1`, `recoveryDurationMs=1473`, `reconciliationCount=1`, `effectStatus=CONFIRMED`, `finalWorkflowStatus=SUCCEEDED`, `staleCommitRejected=true`                                                                                    | `0`       |
| Phase 6 effect crash B (Slack)  | `pnpm test:effect-crash-experiment`   | `outboundMutationRequests=1`, `providerRecordedMutations=1`, `recoveryDurationMs=1385`, `reconciliationCount=1`, `effectStatus=NEEDS_REVIEW`, `finalWorkflowStatus=NEEDS_REVIEW`, `downstreamStatus=CANCELLED`, `staleCommitRejected=true`                                                | `0`       |
| Phase 7 agent crash A/B/C       | `pnpm test:agent-crash-experiment`    | A: `pid=2472`, `recoveryDurationMs=4326` (`totalSteps=6`, `toolStepCount=2`); B: `pid=4468`, `recoveryDurationMs=4058` (`totalSteps=6`, `toolStepCount=2`); C: `pid=11340`, `recoveryDurationMs=4293` (`totalSteps=7`, `unknownReservationsReconciled=1`); all `staleCommitRejected=true` | `0`       |
| **Phase 8 approval D1/D2**      | `pnpm test:approval-crash-experiment` | `worker1Pid=9596`, `worker2Pid=16104`, `pauseDurationMs=1986`, `resumeDurationMs=2062`, `leaseHeldWhilePaused=false`, `effectCount=1`, `duplicateDispatchSkipped=true`                                                                                                                    | `0`       |
| **Phase 8 approval D3**         | `pnpm test:approval-crash-experiment` | `killedChildPid=15468`, `recoveryDurationMs=212`, `effectStatusAfterRecovery=NEEDS_REVIEW`, `staleCommitRejected=true`                                                                                                                                                                    | `0`       |

---

## 7. Final Regression Command Exit Codes & Test Counts

| Command                                  | Result / Test Counts                                                                                        | Exit Code |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------- |
| `pnpm install --frozen-lockfile`         | Lockfile passes supply-chain policies; up to date                                                           | `0`       |
| `pnpm db:generate`                       | Prisma Client `7.10.1` generated                                                                            | `0`       |
| `pnpm db:migrate:status`                 | 8 migrations found; `Database schema is up to date!`                                                        | `0`       |
| `pnpm infra:health`                      | `flowforge-postgres` (`postgres:17.12-alpine`) & `flowforge-valkey` (`valkey/valkey:8.1.13-alpine`) healthy | `0`       |
| `pnpm queue:smoke`                       | BullMQ/Valkey round-trip verified (`107ms`)                                                                 | `0`       |
| `pnpm security:secrets`                  | 314 tracked files, working tree (`2.11 MB`), staged index (`0` blobs), 7 commits (`2.35 MB`) — `0` leaks    | `0`       |
| Pinned Gitleaks `v8.30.1` untracked scan | 21 untracked files (`276.90 KB`), `0` leaks                                                                 | `0`       |
| `pnpm check`                             | Prettier, ESLint, `typecheck`, **25/25 unit test files (100/100 unit tests)**                               | `0`       |
| `pnpm build`                             | All 7 packages + 4 apps (`api`, `web`, `worker`, `scheduler`) built cleanly                                 | `0`       |
| `pnpm test:integration`                  | **Uninterrupted single run: 23/23 integration test files (67/67 integration tests)** (`162.19s`)            | `0`       |
| `pnpm test:crash-experiment`             | Phase 4 worker crash recovery verified                                                                      | `0`       |
| `pnpm test:effect-crash-experiment`      | Phase 6 effect crash A & B verified                                                                         | `0`       |
| `pnpm test:agent-crash-experiment`       | Phase 7 agent crash A, B & C verified                                                                       | `0`       |
| `pnpm test:approval-crash-experiment`    | Phase 8 approval pause/resume D1/D2 & crash D3 verified                                                     | `0`       |
| `pnpm eval:agent`                        | 30 cases, `96.0%` mock accuracy (`24/25`), Macro F1 `96.4%`, schema `27/27`, tool violations `0/30`         | `0`       |
| `pnpm test:e2e`                          | **4/4 Playwright E2E specs passed** (`56.5s`: Phases 5, 6, 7, 8) with strict console/HTTP/XSS monitoring    | `0`       |
| `pnpm audit`                             | `No known vulnerabilities found`                                                                            | `0`       |

---

## 8. Acceptance Classification

| Requirement                                                                                                     | Status           | Evidence                                                                  |
| --------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------- |
| Additive Prisma migration #8 + composite FKs + CHECK constraints                                                | **PASS**         | `pnpm db:migrate:status` (`8` migrations up to date, `EXIT=0`)            |
| Non-forgeable `WeakMap` `ConnectorAuthorizationGrant` trust boundary                                            | **PASS**         | `phase8-connector-authorization` (all bypasses `0` calls + live spy)      |
| All 7 mutation connector types (`github`, `slack`, `http` POST/PUT/PATCH/DELETE)                                | **PASS**         | `phase8-connector-authorization` (`7` records, forbidden headers blocked) |
| All 6 real-PostgreSQL concurrency races & linearization points                                                  | **PASS**         | `phase8-approvals-governance` (full uninterrupted suite `EXIT=0`)         |
| Post-approval invalidation (rotation, revocation, scope, archive, expiry, policy, digest)                       | **PASS**         | `phase8-approvals-governance` + `phase8-connector-authorization`          |
| Post-decision reviewer removal policy (history preserved, execution checks enforced)                            | **PASS**         | `ADR-015` + `phase8-approvals-governance`                                 |
| DAG multi-inbound-path safety, skipped approval forcing skip, dual independent approvals                        | **PASS**         | `approvals.test.ts` + live-DB `phase8-approvals-governance`               |
| Distinct audit lifecycle (`authorization_accepted`, `intent_created`, `submitted`, `confirmed`, `needs_review`) | **PASS**         | `phase8-connector-authorization` + `phase8-approvals-governance`          |
| Safe rerun (fresh approval required) & read-only reconciliation                                                 | **PASS**         | Scenario E integration + E2E; no Force Resend exists                      |
| Real child-worker crash recovery (all 4 suites)                                                                 | **PASS**         | All 4 `pnpm test:*-crash-experiment` scripts (`EXIT=0`)                   |
| Strict E2E monitoring (only pre-login `/auth/me` `401` classified) + XSS escaping                               | **PASS**         | `pnpm test:e2e` (`4/4` passed, `56.5s`, `EXIT=0`)                         |
| Zero secrets / pinned Gitleaks `v8.30.1` tracked + untracked / `pnpm audit` clean                               | **PASS**         | `0` leaks tracked/history/21 untracked, `.gitleaksignore` unchanged       |
| Zero additional financial expenditure (INR 0)                                                                   | **PASS**         | 100% open-source local infrastructure & fixtures                          |
| Live LLM quality (Gemini / Groq / Ollama)                                                                       | **NOT VERIFIED** | Disabled by default under zero-cost policy                                |
| Real live GitHub / Slack / HTTP external mutations                                                              | **NOT VERIFIED** | Disabled by default (`CONNECTOR_LIVE_WRITES_ENABLED=false`)               |
| Remote GitHub Actions CI on uncommitted Phase 8 changes                                                         | **NOT VERIFIED** | Changes remain uncommitted per instructions                               |

## 9. Known Limitations

- One stable logical effect intent and read-only reconciliation prevent duplicate local dispatch and blind resends, **but do not guarantee universal exactly-once or at-most-once remote provider delivery** across network partitions or crash windows after packet transmission.
- `audit_events` is append-only via application APIs; cryptographic tamper-proof WORM storage is not claimed.
- Nondeterministic LLM outputs and real external API responses cannot be deterministically replayed from historical runs.
- Live GitHub/Slack/LLM credentials remain optional and unverified in automated CI.
