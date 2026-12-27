# ADR-015: Exact-Action Approval Authorization & Canonical Proposal Digests

- **Status:** Accepted (Phase 8)
- **Date:** 2026-12-27

## Context

Prior to Phase 8, `humanApproval` nodes were non-executable and all real external mutations were blocked by `LIVE_WRITE_APPROVAL_REQUIRED`. Simple boolean flags (e.g., `approved: true` or model-output `requiresHumanApproval`) are vulnerable to prompt injection, post-approval template mutation, and confused-deputy reuse across workflows, runs, or destinations.

## Decision

1. **Exact-Action Proposal Contract (`NormalizedActionProposalSchema`):** Every approval binds a strict, normalized proposal describing the exact effective mutation (`github:addComment`, `github:addLabels`, `slack:notify`, `http:POST|PUT|PATCH|DELETE`), excluding raw credentials and auth headers.
2. **Pre-Approval Resolution & Freeze:** All template interpolations (`{{nodes.*}}`, `{{prev.*}}`, `{{input.*}}`), URL canonicalization, label deduplication/sorting, header sorting, and Slack broadcast mention neutralization execute **before** presenting the approval to a reviewer.
3. **Canonical SHA-256 Digest:** `proposalDigest = sha256(canonicalizeJson(proposal))` binds `workspaceId`, `runId`, `workflowVersionId`, `targetActionNodeRunId`, `targetActionNodeId`, `connectorKind`, `operation`, `transportMode`, `credentialId`, `credentialVersion`, `destination`, and exact action arguments.
4. **Secret Blocking (Never Silent Redaction):** Proposals containing recognizable secret patterns, bearer tokens, private key blocks, or forbidden headers (`authorization`, `cookie`, `x-api-key`) are rejected with `PROPOSAL_CONTAINS_SENSITIVE_DATA` rather than hiding security-relevant content from the reviewer.
5. **Immutable Approval Decision Preservation:** Legal transitions allow `PENDING -> {APPROVED, REJECTED, EXPIRED, CANCELLED, INVALIDATED}` and `APPROVED -> {INVALIDATED}`. Invalidating a previously approved record sets `invalidatedAt` and `invalidationReason` without erasing `decision`, `decidedByUserId`, or `decidedAt`.
6. **Post-Decision Reviewer Role Change Policy:** Approval decisions are serialized against workspace role mutations using `SELECT id FROM workspaces WHERE id = $wid FOR SHARE`. A decision validly committed while the reviewer held `OWNER` or `APPROVER` survives subsequent reviewer demotion or removal as immutable historical authorization. Regardless of that history, current credential validity/version/scope, workflow archived state, connector live-write policy, approval expiry, cancellation state, and canonical digest integrity MUST all remain valid at the worker execution boundary.
7. **Non-Forgeable Runtime Authorization Grant (`ConnectorAuthorizationGrant`):** A SHA-256 digest binds content but does not independently prove authorization. `packages/connectors/src/authorization-grant.ts` backs grants with a module-private `WeakMap` so plain forged objects or recomputed hashes cannot bypass connector authorization checks.

## Consequences

- Reviewers inspect the exact payload the connector will transmit.
- Any post-approval mutation to destination, content, workflow version, credential version/scope, workflow archive state, expiry, or live-write policy invalidates authorization cleanly.
- Model-generated text, client-supplied flags, and forged plain-object proposals can never authorize side effects.
