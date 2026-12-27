# FlowForge AI — Technical Interview Guide

Everything below maps directly to actual implemented code, database constraints, and measured results in this repository. Where a question asks about larger-scale deployment, implemented behavior is distinguished explicitly from hypothetical redesign.

---

## A. Architecture & Technology Selection

- **Monorepo (`pnpm` workspaces):** Shared `@flowforge/contracts` Zod schemas ensure compile-time and runtime agreement across frontend, API, worker, and scheduler with strict ESLint import boundaries preventing server-only leaks into `apps/web`.
- **Next.js 16 + NestJS 12 + TypeScript strict:** Next.js handles UI, React Flow studio, and the hardened same-origin runtime API/SSE proxy; NestJS provides DI, guards, Swagger, and clean modular monolith boundaries.
- **PostgreSQL 17 + Prisma 7 (`@prisma/adapter-pg`):** Authoritative durable state with composite tenant FKs, triggers, partial unique indexes, and advisory locks.
- **BullMQ 6 + Valkey 8:** Lightweight at-least-once job transport and atomic fail-closed rate limiting. Not the sole copy of any workflow state.
- **Docker Compose + GitHub Actions (5 jobs):** Reproducible zero-cost deployment with hardened non-root images (`node:24.24.0-slim`) and full CI verification (`quality`, `secret-scan`, `integration-and-build`, `e2e`, `container-build-and-smoke`).

## B. Data Structures & Algorithms

- **DAG Representation:** Adjacency map `from -> outgoingEdges[]` and `inDegree` map keyed by node ID. Limits: `<= 100` nodes, `<= 200` edges, `<= 256 KiB` JSON (`packages/contracts/src/workflow-graph.ts`).
- **Kahn's Topological Sort (`packages/engine/src/validate-workflow-graph.ts`):** Builds in-degree counts, seeds queue with `inDegree === 0`, advances index pointer `head` (avoiding `O(n)` `Array.shift()`), decrements downstream degrees. If `visited !== V`, rejects cycle. **Complexity: `O(V + E)` time, `O(V + E)` space.**
- **Dry Run (Conditional Fork & Join):** `Start -> Cond (true/false) -> [Classify | SkipNotice] -> Join -> Output`. When `Cond` resolves `true`, its `true` edge becomes `ACTIVE` and `false` becomes `INACTIVE`. `SkipNotice` has zero `UNRESOLVED` inbound edges and zero `ACTIVE` inbound edges → marked `SKIPPED` and its outgoing edge becomes `INACTIVE` via BFS cascade. `Join` waits until both incoming edges resolve (`Classify` `ACTIVE` + `SUCCEEDED`, `SkipNotice` `INACTIVE`) and runs **once** with deterministic keyed output.
- **Runtime Dependency Resolution (`packages/engine/src/runtime-resolver.ts`):** Re-evaluates impacted downstream nodes per completion transaction (`O(V + E)` worst case).

## C. Distributed Systems

- **Transactional Outbox (`apps/scheduler/src/services/outbox-dispatcher.service.ts`):** Closes the DB–queue dual-write gap. Run/node creation and `outbox(PENDING)` commit atomically in PostgreSQL. Scheduler claims rows with `FOR UPDATE SKIP LOCKED`, enqueues deterministic BullMQ job ID (`node-{id}-gen-{gen}`, `attempts: 1`, IDs only), then marks `DISPATCHED`.
- **At-Least-Once vs Exactly-Once:** Queue transport is at-least-once; PostgreSQL transitions are idempotent via unique constraints, dispatch generations, and monotonic fencing tokens. Universal **exactly-once external side effects** are **not** claimed.
- **Leases & Fencing (`apps/worker/src/processors/workflow-node.processor.ts`):** Claim transaction increments `fence_token` & `attempt_count`, inserts `NodeAttempt`, sets `lease_until`. Completion transaction verifies `status = 'RUNNING'`, matching `lease_owner`, matching `fence_token`, matching `dispatch_generation`, AND `lease_until > NOW()` (PostgreSQL clock!).
- **Deadlock-Free Lock Order:** Claim transactions lock `pg_advisory_xact_lock('ff:ws_claim:' || workspaceId)` first, then `workflow_runs FOR UPDATE`. All other transitions lock `workflow_runs FOR UPDATE` first and never take the advisory lock.
- **External Effect Reconciliation:** Writes `INTENT_RECORDED` before transmit; on crash/timeout, `RecoveryReconciler` performs read-only lookup outside long DB transactions. Confirmed → `CONFIRMED`; unconfirmable → quarantined as `NEEDS_REVIEW` (never blind resend).
- **Scaling Trade-Offs (Measured):** Single-workspace 1→2 workers dropped `5.25 → 3.93 runs/s` (`0.75x`) due to cluster-wide `WORKER_MAX_CONCURRENCY_PER_WORKSPACE=2` contention. Four-workspace avg rose `5.39 → 6.21 runs/s` (`1.15x`, `-32%` median E2E).

## D. AI Engineering

- **Provider Abstraction (`packages/agent/src/providers/`):** `mock`, `gemini`, `groq`, `ollama` behind a unified interface preserving actual `provider`, `model`, and `isMock`.
- **Durable Agent Loop (`packages/agent/src/runtime/durable-agent-runner.ts`):** Checkpoints every model/tool step in `agent_steps` (`uq_agent_steps_node_index`); resumes without repeating confirmed steps after `SIGKILL`.
- **Genuine MCP (`packages/agent/src/mcp/`):** Official `@modelcontextprotocol/sdk` over stdio spawning bundled `mcp-ops-server-entry.js`. Tools are allowlisted and read-only (`search_issues`, `get_issue`, `list_pull_requests`, `get_check_status`).
- **Prompt Injection Defense:** Issue text and tool outputs are treated strictly as untrusted data; tool allowlists, tenant scope, and approval requirements live deterministically in server code outside the prompt.
- **Atomic Token Quotas (`packages/agent/src/quotas/`):** Pre-call PostgreSQL `UsageReservation` across global + workspace hourly UTC windows; abandoned calls settle conservatively as `SETTLED_UNKNOWN`; zero paid fallback.
- **Offline Evaluation (`packages/agent/src/eval/`):** `v1.0.0` (30 cases: `96.0%`, `24/25`) vs independently labeled `v2.0.0` (126 cases: `52.8%`, `57/108`), `100%` schema & adversarial safety. **`LIVE MODEL QUALITY: NOT VERIFIED`.**

## E. Security & Governance

- **Auth & Sessions:** Argon2id (`@node-rs/argon2`), 256-bit opaque token stored SHA-256 hashed, `HttpOnly`/`SameSite=Lax`, mandatory `Secure` in `NODE_ENV=production`, CSRF HMAC bound to session, `OriginCheckGuard`, fail-closed Valkey rate limits.
- **Multi-Tenancy & RBAC:** Default-deny `WorkspacePermissionGuard`, composite tenant FKs across all 21 models, `workspaces FOR UPDATE` protecting the last `OWNER`.
- **Credential Vault:** AES-256-GCM, 96-bit random nonce, 128-bit auth tag, AAD bound to `(workspaceId, credentialId, type, keyVersion)`, zero-downtime key rotation, zero plaintext readback.
- **SSRF & Webhooks:** DNS-pinned IP validation rejecting private/loopback/link-local/metadata ranges; raw-body HMAC-SHA256 webhook verification (`timingSafeEqual`).
- **Exact-Action Approvals:** Canonical SHA-256 `proposalDigest` bound to destination, payload, credential version, and transport mode. Workers re-verify persisted DB approval before transmit (cannot be forged).
- **Supply Chain & Secrets:** Digest-pinned Gitleaks v8.30.1 staged-index scan (`pnpm security:secrets`), recursive Pino/OTel redaction, hardened Next.js proxy, Trivy 5-image scan (`0` fixable CVEs; 11 `HIGH` + 1 `CRITICAL` unfixed Debian OS CVEs disclosed).

## F. Observability & Deployment

- **SSE (`runs-sse.service.ts` + Next.js unbuffered proxy):** `Last-Event-ID` catch-up from PostgreSQL `execution_events`, periodic re-auth, per-user/global stream caps, abort propagation.
- **OTel + Prometheus + Grafana + Jaeger:** W3C `traceparent` propagated `API → Outbox → Worker` (retry Span Links, `FaultIsolatingExporter`); bounded label cardinality; bearer-authenticated scraping with `METRICS_ALLOW_SELF_IP_HOST=true` for per-replica `dns_sd_configs` (`5/5` targets `up`).
- **Container Hardening:** Multi-stage `node:24.24.0-slim`, non-root `node`, unused `npm`/`corepack` stripped from runtime `base` stage, one-shot `migrate`.

## G. OOP, LLD & HLD

- **Design Patterns:** Strategy (`NodeExecutor`, `LlmProvider`, `ConnectorAdapter`), Registry/Factory (`ConnectorRegistry`, node registry), State Machine (`state-machines.ts`), Transactional Outbox (`OutboxDispatcher`), Repository/Unit-of-Work (Prisma `$transaction`), Fault-Isolating Decorator (`FaultIsolatingExporter`).
- **SOLID Highlights:** `packages/engine` is pure & IO-free (easy to unit test to `87.01%` stmts); `LlmProvider` supports open/closed addition of new adapters without touching `DurableAgentRunner`.
- **Larger-Scale Redesign (Hypothetical):** Partition outbox/scheduler by workspace hash, add PgBouncer + read replicas, run multi-instance stateless API behind L7 TLS LB, replace `prom-client` with OTel SDK metrics exporter, shard workers into workspace pools by tier.

---

## H. 45 Project-Specific Interview Questions & Answers

### Architecture & Design

1. **Why build a custom DAG engine instead of using Temporal or Inngest?** To demonstrate first-principles mastery of transactional outbox, DAG resolution, fencing tokens, and reconciliation without hiding core distributed-systems behavior behind an external runtime (ADR-004). _Source:_ `packages/engine/`.
2. **Why PostgreSQL as the source of truth instead of Valkey/Redis?** PostgreSQL gives ACID transactions uniting run/node/edge/outbox/approval writes, composite tenant FKs, and immutability triggers. Losing Valkey never loses committed work. _Follow-up:_ What if Postgres goes down? Readiness returns `503` and writes fail cleanly.
3. **Why separate `api`, `worker`, and `scheduler` processes?** Keeps API latency isolated from node/MCP execution, prevents duplicating singleton cron/recovery loops when scaling workers (`--scale worker=N`), and isolates crashes.
4. **Why a modular monolith API instead of microservices?** Single deployable unit avoids network hops, distributed transactions across auth/workflows/runs/approvals, and operational bloat while keeping strict module boundaries (`apps/api/src/*`).
5. **How do you prevent frontend code from accidentally importing Prisma?** ESLint `no-restricted-imports` rule scoped to `apps/web/**/*.{ts,tsx}` allows only `@flowforge/contracts`. _Source:_ `eslint.config.mjs`.

### Data Structures & Algorithms

6. **Why Kahn's algorithm over DFS for cycle detection?** Kahn yields both deterministic topological ordering and cycle detection (`processedCount !== V`) iteratively in `O(V + E)` without risking call-stack overflow on deep graphs. _Source:_ `packages/engine/src/validate-workflow-graph.ts`.
7. **Why did you avoid `Array.shift()` in Kahn's queue?** `shift()` is `O(V)`, degrading traversal to `O(V²)` on linear chains. Using an integer index pointer keeps dequeue `O(1)`.
8. **How does static topological order differ from runtime scheduling?** Static order only validates acyclicity; runtime scheduling activates/deactivates conditional edges dynamically and executes independent branches concurrently once all inbound edges resolve. _Source:_ `packages/engine/src/runtime-resolver.ts`.
9. **What happens if a `join` node receives one `ACTIVE` branch and one `SKIPPED` branch?** It still executes once after both inbound edges are resolved (no longer `UNRESOLVED`), receiving outputs only from active branches keyed deterministically by node ID.
10. **What if all inbound edges to a `join` are `INACTIVE`?** The `join` itself becomes `SKIPPED` and cascades `INACTIVE` downstream via BFS so no node hangs forever.
11. **Why disallow arbitrary JavaScript expressions in workflow nodes?** Prevents code-injection/RCE and sandbox-escape risks (ADR-10). Data paths use safe regex-validated paths and fixed operators (`packages/engine/src/data-path.ts`).
12. **How do you ensure moving nodes on the canvas doesn't break immutable version digests?** `draftLayout` is persisted separately from semantic `draftDefinition`; canonical SHA-256 hashing covers only `draftDefinition`. _Source:_ `packages/engine/src/canonical-json.ts`.

### Distributed Systems & Reliability

13. **What is the dual-write problem between PostgreSQL and BullMQ, and how did you solve it?** Committing DB state then calling `queue.add()` can crash in between. Writing an `outbox(PENDING)` row in the same DB transaction and dispatching it asynchronously (`SKIP LOCKED`) guarantees eventual enqueue. _Source:_ `apps/scheduler/src/services/outbox-dispatcher.service.ts`.
14. **Why set BullMQ `attempts: 1`?** Avoids multiplying queue retries with PostgreSQL logical retries. PostgreSQL owns retry state (`RETRY_WAIT`, `next_attempt_at`), backoff, and attempt budgets.
15. **What does a monotonic fencing token protect against — and what doesn't it protect against?** Protects **PostgreSQL state** from late commits by a paused/stale worker whose lease expired. It does **not** prevent an external HTTP server from receiving a duplicate request if a worker crashed mid-flight.
16. **How do you reject a stale worker even _before_ the scheduler reaps its expired lease?** The completion transaction checks `lease_until > NOW()` using PostgreSQL's clock alongside `status = 'RUNNING'`, `lease_owner`, `fence_token`, and `dispatch_generation`.
17. **What prevents deadlocks between concurrent worker claims and commits?** Strict canonical lock ordering: claims take `pg_advisory_xact_lock('ff:ws_claim:' || wsId)` then `workflow_runs FOR UPDATE`; commits/cancels/recoveries take `workflow_runs FOR UPDATE` first and never acquire the advisory lock.
18. **How does `Idempotency-Key` handle both identical retries and payload mismatches?** Unique partial index `uq_workflow_runs_ws_wf_idem` + stored SHA-256 `request_fingerprint`. Identical payload returns `202` (`idempotentReplay: true`, 1 DB row); different payload returns `409 Conflict`. _Evidence:_ `benchmarks/verify-idempotency.mjs`.
19. **What happens if Valkey is completely flushed (`FLUSHALL`)?** API returns `503` while Valkey is down, still accepts durable runs (`202`) into Postgres, and once Valkey returns empty, `RecoveryReconciler` re-enqueues pending outbox/stale `READY` rows (`2.66 s` measured recovery).
20. **Why did scaling from 1 to 2 workers slow down a single-workspace benchmark (`5.25 → 3.93 runs/s`)?** Both workers raced on the exact same cluster-wide `WORKER_MAX_CONCURRENCY_PER_WORKSPACE=2` cap, adding lock contention and re-queue overhead. Across 4 workspaces, throughput improved `1.15x` avg (`5.39 → 6.21 runs/s`, `-32%` median E2E).
21. **Why wasn't 4-workspace scaling a full `2.0x`?** Both replicas share one local Docker VM, one Postgres instance, one scheduler, and sub-100 ms DB-bound nodes. _Follow-up:_ How would you scale further? Bigger per-node work, pooled DB connections, partitioned schedulers.
22. **What happens when a worker crashes _after_ calling an external API before committing `CONFIRMED`?** `RecoveryReconciler` checks the `Effect` ledger, runs read-only reconciliation outside long DB transactions, marks `CONFIRMED` if found, or quarantines as `NEEDS_REVIEW` (blocking downstream) if unconfirmable.
23. **Can user cancellation hide an unresolved external effect?** No. Cancellation cannot transition a node with an in-flight/ambiguous `Effect` to clean `CANCELLED` without preserving `NEEDS_REVIEW` reconciliation semantics.
24. **Why do `c=50` outer wall time (`85.46 s`) and DB `e2e max` (`8.79 s`) differ in your benchmark report?** Honest harness measurement artifact: a transient `docker compose exec psql` polling stall delayed the outer script, while PostgreSQL timestamps prove all 50 runs completed in `<= 8.79 s`.

### Agentic AI & MCP

25. **How does `DurableAgentRunner` avoid repeating LLM or tool calls after a worker `SIGKILL`?** Each completed `MODEL_CALL` and `TOOL_CALL` is checkpointed into `agent_steps` (`uq_agent_steps_node_index`). On recovery, the runner rebuilds state from PostgreSQL and skips confirmed steps. _Source:_ `packages/agent/src/runtime/durable-agent-runner.ts`.
26. **What happens to token quotas when a worker crashes mid-LLM call?** Pre-call `UsageReservation` stays `RESERVED` until `RecoveryReconciler` settles it conservatively as `SETTLED_UNKNOWN`, preventing silent oversubscription or unbounded spend.
27. **How is prompt injection mitigated?** Issue bodies, webhooks, and MCP responses are treated as untrusted data. Tool allowlists, tenant scoping, secret stripping, and exact-action approval checks run strictly in deterministic TypeScript/PostgreSQL outside LLM control.
28. **Is your MCP integration real or mocked?** Real official `@modelcontextprotocol/sdk` client/server protocol over stdio (`initialize`, `listTools`, `callTool`, clean transport shutdown). The server's _underlying data_ is deterministic engineering-ops fixture data (not live GitHub API). _Source:_ `packages/agent/src/mcp/`.
29. **Why did mock evaluation accuracy drop from `96.0%` (`v1`) to `52.8%` (`v2`)?** `v2.0.0` is a 126-case independently labeled stress set (vs 30-case `v1` baseline) exposing rule-based mock limitations honestly instead of tuning mocks to game labels. **`LIVE MODEL QUALITY: NOT VERIFIED`.**
30. **Can a failed Gemini/Groq call silently fall back to the mock provider or a paid tier?** No. Mock fallback is never silent, hosted providers default to `false`, and paid fallback does not exist.

### Security & Governance

31. **Why opaque hashed PostgreSQL sessions instead of JWTs?** Instant server-side revocation on logout or membership removal, zero signing-key rotation outages, and zero token payload exposure. _Source:_ `apps/api/src/auth/session.service.ts`.
32. **How do you prevent CSRF on cookie-authenticated endpoints?** Dual layer: `OriginCheckGuard` (checks `Origin`/`Referer`/`Sec-Fetch-Site` on unsafe requests including login/register) + HMAC-SHA256 `X-CSRF-Token` bound to `(CSRF_SECRET, sessionId, sessionTokenHash)` kept in React memory only.
33. **How do you prevent a race that removes the last workspace `OWNER`?** Role updates and removals acquire `SELECT id FROM workspaces WHERE id = $1 FOR UPDATE` before counting remaining owners.
34. **How does the credential vault prevent cross-tenant ciphertext swapping?** AES-256-GCM AAD binds `(workspaceId, credentialId, type, keyVersion)` so copying ciphertext into another workspace/row fails authentication tag verification. _Source:_ `packages/connectors/src/credentials/`.
35. **How is SSRF prevented in `httpRequest`?** Outbound transport binds validated DNS resolution directly to the socket, rejects loopback/private/link-local/metadata IPv4+IPv6 ranges, keeps TLS cert verification on, and blocks unsafe redirects.
36. **Why verify GitHub webhook HMAC over raw bytes instead of `JSON.stringify(req.body)`?** Re-serialization alters key order/whitespace and breaks HMAC-SHA256. NestJS `rawBody: true` + Next.js runtime proxy `arrayBuffer()` preserve exact bytes.
37. **Could a caller bypass human approval by constructing a matching `approvedProposal` SHA-256 hash?** No. A hash proves content equality, not authorization. Workers verify the persisted `APPROVED` database row, reviewer decision state, expiry, and current credential version transactionally before sending.
38. **What happens if a credential rotates after approval but before execution?** Post-approval validation detects the mismatched credential version, preserves the original decision record intact, records `INVALIDATED`, and refuses to execute.
39. **Why did your runtime Next.js proxy strip `x-forwarded-for` and block `%6d%65%74%72%69%63%73`?** Prevents spoofed client IPs in rate-limit/audit logic and closes URL-encoding/case bypasses against `/api/v1/metrics`. _Source:_ `apps/web/src/app/api/v1/[...path]/route.ts`.
40. **How did you remediate the 22 Trivy `HIGH` CVEs without disabling the scanner?** All 22 came from unused base-image `npm`-bundled `tar`. Removing `/usr/local/lib/node_modules/{npm,corepack}` in the runtime `base` stage eliminated all 22 (`0` fixable CVEs across all 5 images) while keeping `pnpm` in build stages.

### Observability, Deployment & Trade-Offs

41. **How does SSE reconnection avoid missing or duplicating events?** Client sends `Last-Event-ID`; server resumes strictly at `seq > lastSeq` from indexed PostgreSQL `execution_events` (`idx_execution_events_ws_run_seq`, `0.791 ms`).
42. **Why use Span Links instead of parent-child spans for retries?** Keeping a root span open during a 15-minute backoff or 24-hour human approval wait creates hanging/broken traces. Span Links preserve causal correlation cleanly.
43. **How do you monitor multiple scaled worker replicas without relaxing `Host` header security?** Prometheus `dns_sd_configs` resolves each worker IP; `METRICS_ALLOW_SELF_IP_HOST=true` accepts an RFC1918 IP-literal `Host` **only** if it equals `req.socket.localAddress`, while still mandating Bearer auth and rejecting forwarding headers.
44. **What does your `100.01 req/s` read benchmark reveal?** Median latency stayed flat at `11.35 ms` with `0` drops, while `p95` jumped from `14.30 ms` (50 rps) to `203.23 ms` (100 rps) — pointing to default `pg.Pool` (`max: 10`) queueing, not missing SQL indexes (`0.32–0.79 ms` in `EXPLAIN ANALYZE`).
45. **If you had 2 more weeks and a production budget, what would you change first?** Configure `pg.Pool`/PgBouncer, run multi-instance API behind TLS LB, replace deprecated `prom-client` with OTel metrics, run authorized live Gemini/Groq/Ollama evaluations, and add optional OIDC SSO + email verification.
