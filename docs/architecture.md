# FlowForge AI — Architecture & System Design

FlowForge AI is a self-hostable engineering-operations **Agentic Workflow and Execution Platform** built as a modular-monolith NestJS API (`apps/api`), dedicated `apps/worker` and `apps/scheduler` processes, and a Next.js App Router frontend (`apps/web`) sharing strict TypeScript domain packages under `packages/*`.

- **PostgreSQL 17** is the sole authoritative durable source of truth (21 relational models, composite tenant FKs, immutability triggers, transactional outbox, fencing tokens, external effect ledger, approval decisions, and atomic token quotas).
- **Valkey 8 + BullMQ 6** provide asynchronous job transport (`flowforge-workflow-nodes`) and atomic fail-closed rate limiting. Losing Valkey never loses committed workflow state; the scheduler reconciles eligible work from PostgreSQL.
- **Zero-cost default policy:** `CONNECTOR_LIVE_WRITES_ENABLED=false`, `AI_HOSTED_PROVIDERS_ENABLED=false`, `OLLAMA_ENABLED=false`, and `OTEL_ENABLED=false`.

> **Design Note:** All diagrams below reflect the **actual implemented codebase and Prisma schema**, not hypothetical designs. Future production scale-out proposals are isolated in Section 11.

---

## 1. High-Level System Architecture

```mermaid
flowchart TD
  U["Browser (Next.js App Router)"] --> P["Runtime API & SSE Proxy (/api/v1/[...path])"]
  G["GitHub Webhook (HMAC-SHA256)"] --> P
  P --> A["NestJS Modular Monolith API (:4000)"]
  A <--> DB[("PostgreSQL 17 (Source of Truth)")]
  A <--> V[("Valkey 8 (Rate Limit & BullMQ)")]
  S["Scheduler Process (Outbox / Reconciler / Cron)"] <--> DB
  S --> V
  V --> W["Worker Replicas (BullMQ Consumers)"]
  W <--> DB
  W --> C["Connector Registry (SSRF-Pinned)"]
  W --> R["Durable Agent Runner"]
  R --> L["LLM Providers (Mock / Gemini / Groq / Ollama)"]
  R --> M["Allowlisted MCP Stdio Server (flowforge-ops)"]
  C --> X["GitHub / Slack / Allowlisted HTTP"]
  A --> T["Telemetry (Pino + OTel + Prometheus)"]
  W --> T
  S --> T
  A -->|Unbuffered SSE| P
```

## 2. Monorepo & Service Boundaries

ESLint enforces strict import isolation (`eslint.config.mjs`): `apps/web` may import `@flowforge/contracts` only — never `@flowforge/database`, `@flowforge/engine`, `@flowforge/agent`, `@flowforge/connectors`, `@flowforge/telemetry`, `prisma`, `bullmq`, `ioredis`, `dotenv`, or `pino`.

```mermaid
flowchart LR
  subgraph Apps
    WEB["apps/web (Next.js 16)"]
    API["apps/api (NestJS 12)"]
    WRK["apps/worker (BullMQ 6)"]
    SCH["apps/scheduler"]
  end
  subgraph Packages
    CTR["@flowforge/contracts"]
    ENG["@flowforge/engine"]
    DBP["@flowforge/database"]
    CON["@flowforge/connectors"]
    AGT["@flowforge/agent"]
    TEL["@flowforge/telemetry"]
    TU["@flowforge/test-utils"]
  end
  WEB --> CTR
  API --> CTR & ENG & DBP & CON & AGT & TEL
  WRK --> CTR & ENG & DBP & CON & AGT & TEL
  SCH --> CTR & ENG & DBP & CON & AGT & TEL
  ENG --> CTR
  DBP --> CTR
  CON --> CTR & ENG & DBP & TEL
  AGT --> CTR & ENG & DBP & CON & TEL
  TU -.->|dev/test only| API & WRK & SCH
```

**Why separate `api`, `worker`, and `scheduler` processes?**

- Isolates HTTP request latency from long-running node executions, MCP child processes, and cron/recovery sweeps.
- Enables independent horizontal scaling of `worker` replicas (`--scale worker=N`) without multiplying singleton schedule/reconciliation sweeps or HTTP ingress ports.
- Allows a worker process to crash (`SIGKILL`) without taking down the API, SSE streams, or the scheduler that recovers its expired lease.

## 3. Complete Database Entity-Relationship Design (21 Prisma Models)

All tenant-scoped tables carry `workspace_id` and composite tenant foreign keys preventing cross-workspace links at the PostgreSQL layer. Published `workflow_versions` are protected by a `BEFORE UPDATE` immutability trigger (`trg_workflow_versions_immutable`), and `workflow_runs` references them with `ON DELETE RESTRICT`.

```mermaid
erDiagram
  USER ||--o{ SESSION : owns
  USER ||--o{ MEMBERSHIP : holds
  WORKSPACE ||--o{ MEMBERSHIP : contains
  WORKSPACE ||--o{ WORKFLOW : owns
  WORKSPACE ||--o{ CREDENTIAL : encrypts
  WORKSPACE ||--o{ AUDIT_EVENT : logs
  WORKSPACE ||--o| WORKSPACE_AI_POLICY : configures
  WORKSPACE ||--o{ USAGE_RESERVATION : meters
  WORKFLOW ||--o{ WORKFLOW_VERSION : publishes
  WORKFLOW ||--o| WORKFLOW_VERSION : activeVersion
  WORKFLOW ||--o{ TRIGGER : defines
  WORKFLOW ||--o{ WORKFLOW_RUN : executes
  WORKFLOW_VERSION ||--o{ WORKFLOW_RUN : snapshots
  TRIGGER ||--o{ WEBHOOK_DELIVERY : receives
  TRIGGER o|--o{ WORKFLOW_RUN : triggers
  WEBHOOK_DELIVERY o|--o{ WORKFLOW_RUN : creates
  WORKFLOW_RUN ||--o{ WORKFLOW_RUN : parentRun
  WORKFLOW_RUN ||--o{ NODE_RUN : contains
  WORKFLOW_RUN ||--o{ EDGE_RUN : tracks
  WORKFLOW_RUN ||--o{ EXECUTION_EVENT : emits
  NODE_RUN ||--o{ NODE_ATTEMPT : records
  NODE_RUN ||--o{ OUTBOX : dispatches
  NODE_RUN ||--o{ EFFECT : produces
  NODE_RUN ||--o{ AGENT_STEP : checkpoints
  NODE_RUN ||--o{ APPROVAL : approvalNode
  NODE_RUN ||--o{ APPROVAL : targetActionNode
```

Key PostgreSQL constraints:

- `workflows(workspace_id, id, active_version_id)` → `workflow_versions(workspace_id, workflow_id, id)`
- `workflow_runs(workspace_id, workflow_id, workflow_version_id)` → `workflow_versions(workspace_id, workflow_id, id)` (`ON DELETE RESTRICT`)
- `uq_workflow_runs_ws_wf_idem` partial unique index enforcing scoped `Idempotency-Key`
- `uq_node_runs_run_node`, `uq_edge_runs_run_edge`, `uq_outbox_kind_node_gen`, `uq_execution_events_run_seq`, `uq_node_attempts_node_attempt_no`, `uq_node_attempts_node_fence_token`
- `uq_agent_steps_node_index`, unique logical effect keys, and unique active approval per target action

## 4. Authentication, Sessions, CSRF & Workspace Authorization

```mermaid
sequenceDiagram
  participant B as Browser
  participant P as Next.js Runtime Proxy
  participant A as NestJS API
  participant V as Valkey Rate Limiter
  participant DB as PostgreSQL

  B->>P: POST /api/v1/auth/login (email, password)
  P->>A: Strip forwarding headers, forward Origin/Cookie/body
  A->>A: OriginCheckGuard (Origin / Referer / Sec-Fetch-Site)
  A->>V: Atomic Lua INCR (HMAC IP & account keys)
  V-->>A: Allowed (429 if exceeded, 503 if Valkey down)
  A->>DB: Find user by normalized email
  A->>A: Argon2id verify (or dummy hash to equalize timing)
  A->>DB: Rotate session, store SHA-256 token_hash
  A-->>B: Set-Cookie ff_session (HttpOnly, SameSite=Lax, Secure in prod) + csrfToken
  B->>P: Mutating API call + Cookie + X-CSRF-Token
  P->>A: Forward request
  A->>A: SessionAuthGuard -> CsrfGuard (timingSafeEqual) -> WorkspacePermissionGuard
```

Role matrix (`packages/contracts/src/permissions.ts`): `OWNER` (all permissions including credentials/members/audit), `EDITOR` (workflows write/publish/archive/execute), `APPROVER` (`approvals:decide` + read), `VIEWER` (read-only redacted views). Member mutations lock `workspaces FOR UPDATE` so the last `OWNER` cannot be removed concurrently.

## 5. Workflow Draft, Validation & Immutable Publication

```mermaid
flowchart LR
  D["Draft Edit (draftDefinition + draftLayout)"] -->|PATCH expectedDraftRevision| L["Optimistic Lock Check (409 on stale)"]
  L --> V["POST /validate — Kahn O(V+E) + BFS + Zod Configs"]
  V -->|Valid| P["POST /publish (TX: SELECT workflows FOR UPDATE)"]
  P --> H["Compute Canonical SHA-256 Digest"]
  H --> WV["INSERT Immutable WorkflowVersion"]
  WV --> AW["UPDATE workflows.active_version_id + AuditEvent"]
```

Draft layout positions (`draftLayout`) are stored separately from the semantic graph (`draftDefinition`), so moving nodes on the React Flow canvas does not alter the semantic version digest.

## 6. DAG Orchestration & Runtime Dependency Resolution

Static validation uses **Kahn's topological sort** (`packages/engine/src/validate-workflow-graph.ts`, **`O(V + E)` time and space**) with an index-pointer queue (avoiding `Array.shift()`), plus BFS reachability from the unique trigger node, port checks, cycle rejection, and strict per-node config validation (zero `eval` or arbitrary JS).

```mermaid
flowchart TD
  T["Trigger Node (READY)"] --> P["Parent Succeeds -> Active Outgoing Ports"]
  P --> E["Mark matching edges ACTIVE, non-matching INACTIVE"]
  E --> Check{"Any inbound edge still UNRESOLVED?"}
  Check -->|Yes| Wait["Leave target PENDING"]
  Check -->|No| AnyActive{"At least one ACTIVE inbound edge?"}
  AnyActive -->|Yes| Ready["Mark target READY + Insert Outbox"]
  AnyActive -->|No| Skip["Mark target SKIPPED -> BFS cascade INACTIVE"]
```

## 7. Transactional Outbox & Queue Dispatch

```mermaid
sequenceDiagram
  participant API as RunsService / Worker
  participant DB as PostgreSQL
  participant S as OutboxDispatcher (Scheduler)
  participant Q as BullMQ / Valkey

  API->>DB: BEGIN -> insert run/node/outbox(PENDING) -> COMMIT
  loop Every SCHEDULER_OUTBOX_POLL_INTERVAL_MS (250ms)
    S->>DB: SELECT ... FOR UPDATE SKIP LOCKED -> CLAIMED
    S->>Q: add(jobId="node-{id}-gen-{gen}", attempts=1, IDs only)
    S->>DB: UPDATE outbox SET status=DISPATCHED WHERE claim_owner & claim_until > NOW()
  end
```

BullMQ runs with `attempts: 1` and minimal IDs-only payloads (no passwords, credentials, or full workflow inputs). PostgreSQL owns all logical retries and durable state.

## 8. Worker Claim, Lease, Heartbeat & Fencing

```mermaid
sequenceDiagram
  participant Q as BullMQ
  participant W as WorkerNodeProcessor
  participant DB as PostgreSQL

  Q->>W: Deliver job (at-least-once)
  W->>DB: BEGIN -> pg_advisory_xact_lock(workspace claim) -> SELECT workflow_runs FOR UPDATE
  W->>DB: Verify READY, generation, WORKER_MAX_CONCURRENCY_PER_WORKSPACE
  W->>DB: Increment fence_token & attempt_count, insert NodeAttempt, set lease_until
  W->>DB: COMMIT
  Note over W: Execute outside DB transaction (periodic conditional lease heartbeat)
  W->>DB: BEGIN -> SELECT workflow_runs FOR UPDATE
  W->>DB: Verify RUNNING, lease_owner, fence_token, generation, lease_until > NOW()
  alt Fence valid
    W->>DB: Persist output, resolve edges, enqueue downstream outbox -> COMMIT
  else Stale or expired worker
    W-->>W: Commit rejected (zero state corruption)
  end
```

**Canonical lock order (deadlock-free):** Claim transactions acquire `pg_advisory_xact_lock(hashtextextended('ff:ws_claim:' || $workspaceId, 0))` first, then `workflow_runs FOR UPDATE`. All commit/cancel/recovery transactions lock `workflow_runs FOR UPDATE` first and never acquire the workspace advisory lock.

## 9. Retry & Crash Recovery

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> READY: Inbound resolved (≥1 ACTIVE)
  PENDING --> SKIPPED: All inbound INACTIVE
  READY --> RUNNING: Worker claims + fence_token++
  RUNNING --> SUCCEEDED: Fenced commit
  RUNNING --> RETRY_WAIT: Transient error / capacity deferred
  RUNNING --> WAITING_APPROVAL: humanApproval node
  RUNNING --> NEEDS_REVIEW: Uncertain external effect
  RUNNING --> FAILED: Permanent error / budget exhausted
  RUNNING --> CANCELLED: Cooperative stop
  RETRY_WAIT --> READY: Scheduler promotes due next_attempt_at
  RUNNING --> READY: Expired lease reaped (LEASE_LOST + gen++)
  WAITING_APPROVAL --> SUCCEEDED: Approved decision
  WAITING_APPROVAL --> FAILED: Rejected / expired
```

**At-least-once vs exactly-once:** Queue transport is **at-least-once**; PostgreSQL state transitions are idempotent via unique constraints, dispatch generations, and monotonic fencing tokens. Universal **exactly-once external side effects** are explicitly **not** claimed.

## 10. External Effect Ledger & Reconciliation

```mermaid
sequenceDiagram
  participant W as Worker
  participant DB as PostgreSQL (effects)
  participant X as External Provider (or Fixture)
  participant R as RecoveryReconciler

  W->>DB: Persist Effect INTENT_RECORDED (stable logicalEffectKey)
  W->>DB: Transition to IN_FLIGHT (outside long DB tx after commit)
  W->>X: Send mutation (with deterministic correlation marker)
  alt Confirmed response
    W->>DB: Fenced update -> CONFIRMED
  else Worker crashes / timeout (ambiguous)
    R->>X: Read-only lookup by correlation marker
    alt Found at provider
      R->>DB: Update -> CONFIRMED (no duplicate resend)
    else Not found / unsupported lookup
      R->>DB: Quarantine -> NEEDS_REVIEW (blocks downstream)
    end
  end
```

## 11. Durable Agent Execution Loop

```mermaid
flowchart TD
  Start["Load policy, bounded context & AgentStep checkpoints"] --> Step{"Next step < maxSteps & within deadline?"}
  Step -->|No| Fail["Fail / Stop safely"]
  Step -->|Yes| Reserve["Atomic UsageReservation (global + workspace)"]
  Reserve -->|Exhausted| Deny["Hard stop (no paid fallback)"]
  Reserve -->|Granted| LLM["Invoke LlmProvider (timeout + AbortSignal)"]
  LLM --> Settle["Settle actual tokens (or SETTLED_UNKNOWN if ambiguous)"]
  Settle --> Type{"Tool call or final output?"}
  Type -->|Final JSON| Zod["Validate against Zod output schema -> Persist AgentStep"]
  Type -->|Tool call| Allow{"Tool in allowlist & schema valid?"}
  Allow -->|No| Block["Deny tool + record policy violation"]
  Allow -->|Yes| MCP["Invoke read-only MCP tool -> Sanitize observation -> Checkpoint"]
  MCP --> Step
```

## 12. LLM Provider Abstraction

```mermaid
classDiagram
  class LlmProvider {
    <<interface>>
    +generate(request, signal) ModelResponse
  }
  LlmProvider <|.. MockProvider
  LlmProvider <|.. GeminiProvider
  LlmProvider <|.. GroqProvider
  LlmProvider <|.. OllamaProvider
  DurableAgentRunner --> LlmProvider
  DurableAgentRunner --> QuotaManager
  DurableAgentRunner --> McpClient
```

All adapters normalize messages, structured outputs, tool calls, token usage, finish reasons, and typed errors while preserving actual `provider`, `model`, and `isMock` metadata. Hosted providers (`Gemini`, `Groq`) and local `Ollama` remain disabled unless explicitly enabled.

## 13. MCP Client / Server Interaction

```mermaid
sequenceDiagram
  participant W as Worker (DurableAgentRunner)
  participant C as MCP SDK Stdio Client
  participant S as mcp-ops-server-entry.js (Subprocess)

  W->>C: Connect over stdio (fixed bundled path)
  C->>S: MCP initialize
  C->>S: listTools (verified against node allowedTools)
  W->>C: callTool(name, validatedArgs)
  S-->>C: Read-only fixture result
  C-->>W: Treat output strictly as untrusted data (sanitize)
  W->>C: Close transport cleanly
```

## 14. Atomic Token Quota Reservation & Settlement

```mermaid
sequenceDiagram
  participant W as Worker
  participant DB as PostgreSQL (usage_reservations)
  participant L as LLM Provider

  W->>DB: BEGIN -> Check global & workspace hourly windows -> INSERT RESERVED (unique logicalCallKey) -> COMMIT
  alt Call succeeds with usage
    W->>DB: Settle actual input+output tokens (never hides overshoot)
  else Crash mid-call
    Note over DB: Scheduler reconciles abandoned row -> SETTLED_UNKNOWN (conservative hold)
  end
```

## 15. Human Approval Pause & Resume

```mermaid
sequenceDiagram
  participant W as Worker
  participant DB as PostgreSQL
  participant R as Approver (OWNER / APPROVER)
  participant S as Scheduler

  W->>DB: TX: compute canonical SHA-256 proposalDigest -> INSERT Approval(PENDING) -> Node WAITING_APPROVAL (zero lease held)
  R->>DB: POST /approvals/:aid/decision (expectedProposalDigest)
  DB-->>DB: Atomic verify PENDING, unexpired, role, digest match -> APPROVED + AuditEvent
  DB->>S: Enqueue target action node via Outbox
  S->>W: Dispatch target action
  W->>DB: Re-verify persisted Approval + current credential version + live-write policy
```

Callers cannot forge an `approvedProposal` object; approval authority originates strictly from the persisted DB decision consumed transactionally at execution time.

## 16. Signed Webhook & UTC Schedule Processing

```mermaid
flowchart LR
  GH["GitHub POST /webhooks/github/:connectionId"] --> Lim["Fail-closed Valkey rate limit"]
  Lim --> Sig["Raw-body HMAC-SHA256 (timingSafeEqual)"]
  Sig --> Dedup["UNIQUE(source, connectionId, deliveryId)"]
  Dedup --> Tx["TX: Insert WebhookDelivery + WorkflowRun + Outbox -> 202"]

  Cron["Scheduler ScheduleTriggerService"] --> Lock["Claim due enabled UTC triggers FOR UPDATE SKIP LOCKED"]
  Lock --> Adv["TX: Advance next_due_at + Insert WorkflowRun + Outbox"]
```

## 17. SSE Execution Event Streaming & Reconnect

```mermaid
sequenceDiagram
  participant B as Browser EventSource
  participant N as Next.js SSE Proxy Route
  participant A as NestJS RunsSseService
  participant DB as PostgreSQL (execution_events)

  B->>N: GET /api/v1/workspaces/:wid/runs/:rid/events/stream (Last-Event-ID)
  N->>A: Forward Cookie + Last-Event-ID (unbuffered, no-transform)
  A->>A: Enforce per-user & global stream caps + periodic re-auth
  loop Poll bounded batches
    A->>DB: SELECT ... WHERE workspace_id=$1 AND run_id=$2 AND seq > $lastSeq ORDER BY seq LIMIT N
    DB-->>A: Ordered events
    A-->>B: id: seq / event: execution_event
  end
  B-->>N: Disconnect / abort -> upstream AbortController + reader.cancel()
```

## 18. Observability & Distributed Tracing

```mermaid
flowchart LR
  API["@flowforge/api"] -->|traceparent persisted in workflow_runs| DB[("PostgreSQL Outbox")]
  DB --> SCH["@flowforge/scheduler"]
  SCH -->|BullMQ payload traceparent| WRK["@flowforge/worker"]
  API & SCH & WRK -->|OTLP HTTP (optional)| J["Jaeger 2.9.0"]
  P["Prometheus v3.5.0 (Bearer token)"] -->|api:4000, scheduler:9465| API & SCH
  P -->|dns_sd_configs + self-IP check| WRK
  G["Grafana 12.1.1 (no anon auth)"] --> P
```

Attempt 1 uses parent-child spans; retries and lease recoveries emit **Span Links** so traces remain causally accurate without keeping spans open across human approval waits. `FaultIsolatingExporter` ensures exporter failures never break workflow execution.

## 19. Docker Deployment Topology

```mermaid
flowchart TD
  Client["Client (HTTPS via Reverse Proxy in Prod / 127.0.0.1 in Local Demo)"] --> Web["web:3000 (Next.js non-root node)"]
  Web -->|Runtime proxy API_INTERNAL_BASE_URL| Api["api:4000 (NestJS non-root node)"]
  Mig["migrate (one-shot Prisma 7 deploy)"] -.->|service_completed_successfully| PG[("postgres:17.12-alpine")]
  Api & Wrk["worker (scaled 1..N, non-root node)"] & Sch["scheduler (non-root node)"] --> PG
  Api & Wrk & Sch --> VK[("valkey:8.1.13-alpine (internal only)")]
```

All 5 images build from `infra/docker/Dockerfile` (`node:24.24.0-slim`, `pnpm@12.30.1`), remove unused base-image `npm`/`npx`/`corepack`, and run as non-root user `node`.

---

## 20. Security & AI Trust Boundaries

- **Untrusted inputs:** Issue bodies, webhook payloads, HTTP responses, and MCP tool outputs are treated strictly as untrusted data — never interpolated into executable expressions or elevated into tool/approval permissions.
- **No secrets in prompts:** Encrypted credentials are decrypted just in time inside connector execution boundaries only.
- **No public proxy:** `httpRequest` enforces DNS-pinned IP validation rejecting loopback, private, link-local, and cloud metadata endpoints.
- **No secret leakage:** Recursive redaction runs across Pino logs, serialized errors, and OpenTelemetry span attributes; digest-pinned Gitleaks v8.30.1 runs locally and in CI.

## 21. Implemented Architecture vs Future Production Scale-Out

| Area              | Implemented Today (v1.0.0)                                                               | Future Production Enhancement                                                |
| ----------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| API & Workers     | Single API process + horizontally scalable `worker` replicas on one Postgres/Valkey pair | Multi-instance API behind load balancer + configurable `pg.Pool` / PgBouncer |
| Scheduler         | Singleton/multi-instance safe via `SKIP LOCKED`                                          | Dedicated partitioned dispatcher shards by workspace hash                    |
| Observability     | Optional loopback Prometheus/Grafana/Jaeger Compose profile                              | Centralized HA OTel collector + managed log retention                        |
| Auth              | Local Argon2id + PostgreSQL opaque sessions                                              | Optional email verification, password reset, and OIDC/SAML SSO               |
| Live Integrations | Gated (`CONNECTOR_LIVE_WRITES_ENABLED=false`) + fixture MCP                              | Authorized GitHub App live write deployment + live LLM eval suite            |
