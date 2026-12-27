# ADR-017: Approval Consumption & External Effect Safety

- **Status:** Accepted (Phase 8)
- **Date:** 2026-12-27

## Context

Even after an authorized reviewer approves an exact action, bugs, replays, or direct connector invocations could accidentally send an unauthorized mutation, reuse one approval for multiple side effects, or blindly resend an ambiguous external request.

## Decision

1. **Transactional Boundary Verification & Post-Approval Invalidation (Worker Phase 1 TX):** Inside the fenced transaction that creates/updates the `Effect` row (before decrypting credential ciphertext), the worker atomically verifies server policy (`allowLiveWrites` / `fixtureModeEnabled`), workflow non-archived state, connector/operation match, workspace/destination scope, credential reference, credential unrevoked + `secretVersion` + `keyVersion` + `transportMode` + metadata scope (`allowedRepos`/`allowedChannels`/`allowedHosts`), workflow version, run ID, target node run/ID, `APPROVED` decision state, canonical digest recomputation (`timingSafeEqual`), post-approval expiry (`expiresAt > NOW()`), cancellation/fencing state, and consumption binding. Failures on an `APPROVED` record transition it to `INVALIDATED` while preserving original decision metadata immutably.
2. **Defense-in-Depth at Connector Boundary (`WeakMap` Grant):** `githubAction`, `slackNotify`, and mutating `httpRequest` descriptors independently enforce that live writes (`transportMode === 'live'`) require **both** `policy.allowLiveWrites === true` **and** a valid single-use `ConnectorAuthorizationGrant` minted strictly from a persisted DB approval transaction (`mintConnectorAuthorizationGrant` / `verifyConnectorAuthorizationGrant`). Direct connector calls bypassing the worker or passing forged plain objects fail with `LIVE_WRITE_APPROVAL_REQUIRED` or `FORGED_AUTHORIZATION_GRANT`.
3. **Frozen Payload Execution & JIT Credential Decryption:** Connectors execute strictly with the frozen proposal verified inside the grant instead of re-interpolating workflow templates, and credential secrets are decrypted strictly after Phase 1 TX commits immediately before Phase 2 outbound transport submission.
4. **One-Action Consumption & Safe Retry:** `approvals.consumed_effect_key` binds an approval to a single `logicalEffectKey`. Reuse is allowed **only** when `consumedEffectKey === logicalEffectKey` **and** the existing `Effect` is `DEFINITELY_FAILED`. `IN_FLIGHT`, `CONFIRMED`, and `NEEDS_REVIEW` effects refuse blind resend.
5. **Distinct Audit Lifecycle:** Audit records distinguish `effect.authorization_accepted`, `effect.intent_created` (Phase 1 TX), `effect.submitted` (post-commit pre-transport), `effect.confirmed` (Phase 3 / reconciliation confirm), and `effect.needs_review` (ambiguous outcome).
6. **Default Safety Posture:** `CONNECTOR_LIVE_WRITES_ENABLED=false` remains enforced by default in `.env.example`, runtime config, and CI. MCP tools remain strictly read-only.

## Consequences

- Zero TOCTOU gap between authorization check and effect intent creation.
- An approval can never authorize an unrelated action, a skipped/bypassed DAG path, or a new run.
- One stable logical effect intent and read-only reconciliation prevent duplicate local dispatch and blind resends, **but do NOT imply universal exactly-once or at-most-once remote provider delivery** across network partitions or crash windows after packet transmission.
