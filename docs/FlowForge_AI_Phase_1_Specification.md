# FlowForge AI — Phase 1: Requirements and System Design

**Revision:** 1.0 | 25 December 2026
**Status:** Proposed baseline, not an implemented system
**Deadline:** Target 3 January 2027; 4–7 January optional buffer
**Budget:** ₹0 additional spending; no mandatory paid API, hosting, trial credit, or billing account
**Purpose:** Interview-ready flagship portfolio project, not a startup launch. Commercial suitability is a design criterion, not a revenue or customer acquisition obligation.

## 1. Product definition

A self-hostable engineering-operations automation platform with an independently implemented durable DAG orchestration engine and a governed AI agent runtime. It enables developers to author workflows, trigger runs, inspect progress, approve sensitive actions, and recover from failures.

### Market rationale
Study n8n/Activepieces (visual automation), Zapier/Make (integrations), Windmill (developer automation), Temporal/Inngest (durable execution), Langfuse (AI observability), and MCP (tool interfaces). The portfolio's distinction is the original implementation, specific engineering-operations workflow templates, transparent execution semantics, reliability experiments, and security design. Competitors already overlap in capabilities; this is a product-positioning hypothesis, not a claim of unique invention or validated demand.

### Personas and primary stories
- Owner: create a workspace, manage members, configure credentials/policies, inspect audit logs.
- Editor: create, validate, publish and run workflows; inspect executions; cancel or rerun authorized runs.
- Approver: inspect the exact proposed action and approve/reject once, without broad write access.
- Viewer: inspect permitted workflow definitions and redacted execution details.
- Recruiter/demo guest: explore seeded sample workflows and run bounded fixture-mode workflows; no real external writes, arbitrary URLs or access to secrets.

### Primary scenarios
1. GitHub issue triage: signed issue webhook → classify → search related issues with allowed MCP tool → draft labels/comment → approval → GitHub action → audit.
2. Scheduled engineering report: fetch PRs, issues, CI results in parallel → join → summarize → dashboard or configured notification.
3. Controlled failure demo: kill a worker, recover a runnable node, replay an event, exercise a rate limit, and prove recorded state and supported idempotency.
A production incident triage extension can be discussed after release, without silently replacing any agreed scope.

## 2. Requirements and acceptance criteria

| ID | Requirement | Acceptance criterion |
|---|---|---|
| FR01 | Account and sessions | Login/logout, password hashing, expiry, secure cookies, rate limits; two independent accounts tested |
| FR02 | Organizations and RBAC | Owner/editor/approver/viewer permissions; every scoped access validates auth and membership; deny cross-tenant IDs |
| FR03 | Workflows and snapshots | Create/edit/duplicate/archive; publish immutable validated versions; run refers to published version |
| FR04 | Visual authoring | React Flow canvas, node palette, typed configuration, connection editing, accessible controls and validation errors |
| FR05 | DAG engine | Cycle/invalid edge rejection; deterministic ordering, fan-out/join, conditional routing, skipped branches |
| FR06 | Run lifecycle | Persist run/node/attempt status, results, timestamps, error classes, cancellation and history |
| FR07 | Triggers | Manual, signed GitHub webhook, scheduled UTC occurrence; duplicate events produce no additional run per target |
| FR08 | Connectors | GitHub read/write with least privileges; allowlisted HTTP; Slack notification; deterministic fixtures for tests |
| FR09 | AI providers | Gemini, Groq, Ollama, and explicitly labeled mock; normalized structured outputs, quota checks, bounded fallback |
| FR10 | Agent harness | Bounded steps, provider abstraction, persisted tool call history, context budget, timeout, tool schema validation |
| FR11 | MCP | Discover allowlisted tools, invoke validated inputs, record outputs; deny disallowed tools and never silently elevate |
| FR12 | Approvals | Durable pending record; decision bound to proposed action, authorized reviewer, expiry, atomic single decision, restart recovery |
| FR13 | Queue | BullMQ workers with bounded concurrency, durable DB-backed dispatch, periodic reconciliation |
| FR14 | Reliable effects | Retry transient failures, stable effect keys, reconcile uncertain external outcomes; no blanket exactly-once claim |
| FR15 | Visibility | Run timeline, node details, redacted logs, metrics, traces and audit records; SSE reconnect |
| FR16 | Quotas | Per-workspace and global caps, rate limiting, token and request budget, no paid fallback |
| FR17 | Rerun/dead letter | Terminal failure inspection; new run from immutable definition; helpers for safe reconciliation; intentional external effects require approval |
| FR18 | Evaluation | Labeled issue dataset, deterministic fixtures, evaluation reports and live-model measurements where quota permits |
| FR19 | Security | Secret encryption, input and URL controls, tenant isolation, webhook signatures, audit redaction, negative tests |
| FR20 | Shipability | Unit/integration/E2E/failure/load suites, Docker Compose, CI, architecture documentation, local demo; hosted demo if eligible |

Nonfunctional target: 100 lightweight concurrent executions, 100 lightweight requests/sec, ingestion p95 <200 ms under documented local test conditions, recovery within 60 seconds in controlled cases, 80% critical engine coverage. These are goals, not results. Never invent test outcomes. Measure external-call latency separately. Actual hardware and workload must be published.

## 3. UI specification

Consistent, distinct developer-tool visual identity; no proprietary interface copying. Desktop-first workflow canvas, responsive navigation and run review.
- Login/register: accessible form, feedback, demo mode clearly labeled.
- Workspace dashboard: workflow counts, active/failed runs, recent activity, quick create.
- Workflows: search, filter, draft/published state, version, trigger, recent execution.
- Editor: node palette, interactive canvas, connection handles, inspect/configure sidebar, save draft, validation, publish, run. Show validation errors inline, prevent invalid publication.
- Executions: filter by status/workflow/time, run detail with graph state, chronological timeline, attempt data, sanitized input/output, retry/re-run/cancel controls according to policy.
- Approvals: pending queue, exact action preview, originating run, reviewer controls and expiry.
- Credentials/integrations: create/test/delete with safe metadata only; cannot read secret back.
- Settings: workspace, members/roles, quota policy, allowed tools.
- Observability/evaluation: execution outcomes, duration, retry counts, provider usage, quality metrics, accessible labels.
No decorative metrics or success indicators backed by hardcoded data. Demo fixtures explicitly labeled.

### User flow
Sign in → workspace → create workflow → add/configure nodes → validate → publish immutable version → run or await trigger → inspect execution → approve/reject if requested → view final status and metrics.

## 4. HLD

Start with modular monolith API and separate worker/scheduler processes sharing domain packages, not arbitrary microservices.

```mermaid
flowchart TD
  U[Browser: Next.js] --> A[NestJS API]
  G[GitHub Webhook] --> A
  A --> P[(PostgreSQL: source of truth)]
  S[Scheduler / Reconciler / Outbox Dispatcher] <--> P
  S --> Q[(Valkey + BullMQ)]
  Q --> W[Worker Processes]
  W <--> P
  W --> C[Connector Registry]
  W --> R[Agent Runtime]
  R --> L[LLM Provider Adapters]
  R --> M[Allowlisted MCP Tool Servers]
  C --> X[GitHub / Slack / Approved HTTP]
  W --> O[Telemetry and sanitized logs]
  A --> O
  A -->|SSE| U
  P --> A
```

### ADR decisions
- ADR-01 TypeScript across UI/API/workers: shared contracts, fewer context switches, type checking, no mandatory Python service.
- ADR-02 NestJS: modules, dependency injection, guards and structured API. Next.js separate from worker runtime.
- ADR-03 PostgreSQL canonical state; Valkey/BullMQ provides transport, not authoritative workflow status. Redis loss must be recoverable from DB.
- ADR-04 Custom graph engine; Temporal/Inngest architectural references, not required services.
- ADR-05 Immutable workflow versions; public rerun creates a NEW run, not deterministic historical replay of real effects.
- ADR-06 Transactional outbox/lease fencing; handles DB–queue dual-write gap and stale worker commits; neither guarantees exactly-once external effects.
- ADR-07 Provider adapters + mock/local modes; never add paid API billing or automatically fall back to paid models.
- ADR-08 SSE with event cursor/resync rather than WebSocket for one-way updates.
- ADR-09 Docker Compose as canonical feature-complete deployment. Hosted public demo optional, bounded, restricted; no simulated production availability or keep-alive circumvention.
- ADR-10 No arbitrary user JavaScript/shell execution, integration marketplace, real billing, or startup launch. Security-critical functionality is in scope.
- ADR-11 Auth: self-hosted, server-managed opaque sessions stored hashed in PostgreSQL; modern password-hashing library, cookie auth, CSRF defense. Avoid authoring cryptographic primitives.
- ADR-12 Adopt permissively licensed dependencies where possible; review licenses and model use terms. No copied tutorial product code or UI.

## 5. LLD and contracts

Suggested monorepo:
```
apps/
  web/              # Next.js frontend
  api/              # NestJS HTTP API, SSE, auth
  worker/           # BullMQ processors
  scheduler/        # due schedules, dispatch, lease recovery
packages/
  contracts/        # Zod schemas, DTOs, node registry contracts
  engine/           # graph planner, state transitions, dependency resolver
  database/         # Prisma schema, migrations, repositories
  connectors/       # GitHub/Slack/HTTP implementations
  agent/            # loop, provider adapters, tool policies, MCP adapter
  telemetry/        # logging/metrics/tracing helpers
  test-utils/       # fixtures, fake clock, failure injection
infra/              # Docker Compose, monitoring config, optional deploy profile
docs/               # PRD, HLD, LLD, ADR, threat model, API, benchmark, interview
.github/workflows/
```

### Engine interfaces (conceptual TypeScript)
```ts
interface NodeExecutor {
  kind: string;
  execute(ctx: ExecutionContext, config: unknown): Promise<NodeResult>;
}
interface LlmProvider {
  generate(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse>;
}
interface ToolExecutor {
  invoke(request: ToolRequest, ctx: ExecutionContext): Promise<ToolResult>;
}
interface EffectAdapter {
  execute(effect: EffectRequest): Promise<EffectResult>;
  reconcile(effect: EffectRequest): Promise<ReconciliationResult>;
}
interface RunRepository {
  transaction<T>(fn: (tx: RunTransaction) => Promise<T>): Promise<T>;
}
```
Types are interface contracts to refine, not code claimed implemented. Use Strategy (node execution/providers/connectors), Registry/Factory (approved handler lookup), Repository (persistence), dependency injection (testability); state machine (valid transitions), outbox (durable dispatch). Keep external effects separated from decision logic. UML:
```mermaid
classDiagram
  WorkflowService --> GraphValidator
  WorkflowService --> RunRepository
  RunCoordinator --> DependencyResolver
  RunCoordinator --> RunRepository
  RunCoordinator --> OutboxDispatcher
  Worker --> NodeRegistry
  NodeRegistry --> NodeExecutor
  AgentExecutor ..|> NodeExecutor
  AgentExecutor --> LlmProvider
  AgentExecutor --> ToolPolicy
  AgentExecutor --> MCPAdapter
  ConnectorExecutor ..|> NodeExecutor
  ConnectorExecutor --> EffectAdapter
  ApprovalExecutor ..|> NodeExecutor
  ApprovalExecutor --> RunRepository
```

### Workflow definition v1
JSON validated by shared runtime schemas. Node type and schema version are explicit; credential IDs are references, never raw credentials.
```json
{
  "schemaVersion": 1,
  "nodes": [
    {"id":"start","type":"manualTrigger","config":{}},
    {"id":"a","type":"transform","config":{"fields":{"message":"hello"}}},
    {"id":"end","type":"output","config":{}}
  ],
  "edges":[
    {"from":"start","to":"a","port":"default"},
    {"from":"a","to":"end","port":"default"}
  ]
}
```
Node types: manualTrigger, webhookTrigger, scheduleTrigger, transform, condition, join, githubRead, githubAction, httpRequest, slackNotify, aiAgent, humanApproval, output. Restrict expressions to validated data paths and safe predefined operators; no eval. Config schema for every node includes required fields, provider/credential refs, output contract, and permitted timeout/retry policy. Version limits initially 100 nodes, 200 edges, bounded payload/output; configurable downward for demo. Exactly one trigger per published graph; all nodes reachable from trigger; unique IDs/valid ports; invalid cycles/duplicates rejected; enforce compatible schemas to the extent feasible.

### DAG algorithm
Kahn topological traversal: construct adjacency and in-degree maps, queue zero-in-degree nodes, decrement successor degrees; if processed != vertex count, reject cycle. Complexity O(V+E), space O(V+E). Do not confuse static ordering with runtime scheduling.

Initialize node and edge-run records; edges unresolved, root READY. On a parent success, select eligible outgoing edges; mark others inactive. On skip, outgoing edges inactive. A node is eligible only after all inbound edges are resolved; it runs once if at least one inbound edge is active and all active required parents succeeded, otherwise becomes SKIPPED if all inactive. A join receives outputs of active branches deterministically keyed by node ID. Permanent failure fails the run (pending descendants blocked/cancelled, already running siblings drained/cancelled safely); no implicit continue-on-error. Agent loops are bounded internal steps, never graph cycles. Concurrent completions lock run row or use equivalent compare-and-set and unique constraints. Never publish two dispatches for the same node dispatch generation.

### Dry run: conditional fork and join

Graph: Start → Condition; true → Classify → Join; false → SkipNotice → Join; Join → Output. With condition true, the Condition transaction activates its true edge and deactivates the false edge. Classify becomes READY, SkipNotice becomes SKIPPED and its outgoing edge becomes inactive. Join waits for Classify to succeed, sees both incoming edges resolved (one active, one inactive), and is dispatched once. Output receives the Join result. In the engineering-report graph, all three data-fetch branches are active, so the join waits for all three, irrespective of completion order. Test both orders and all-inactive branches.

```mermaid
sequenceDiagram
  participant Client
  participant API
  participant DB as PostgreSQL
  participant Dispatch as Dispatcher
  participant Queue as BullMQ
  participant Worker
  Client->>API: POST run (idempotency key)
  API->>DB: transaction: run, nodes, outbox
  DB-->>API: commit
  API-->>Client: 202 runId
  Dispatch->>DB: claim outbox
  Dispatch->>Queue: enqueue deterministic job
  Dispatch->>DB: mark dispatched
  Queue->>Worker: job delivery
  Worker->>DB: claim READY node + fence
  Worker->>Worker: bounded executor / approved effect
  Worker->>DB: transaction: result, edges, next outbox
  DB-->>Worker: commit
  Worker-->>Queue: acknowledge
  Client->>API: reconnect SSE
  API->>DB: fetch durable events
  API-->>Client: state updates
```

### Run and node states
Run: QUEUED → RUNNING → WAITING_APPROVAL (when no runnable/running work but approvals pending) → RUNNING; terminal SUCCEEDED/FAILED/CANCELLED/NEEDS_REVIEW. CANCEL_REQUESTED allows workers to stop cooperatively; final cancellation after in-flight outcomes accounted for. Approval does not block unrelated branches. A run with any uncertain write outcome enters NEEDS_REVIEW and stops scheduling affected downstream work; explicit review/reconcile determines next step.

Node: PENDING → READY → RUNNING → SUCCEEDED | RETRY_WAIT | WAITING_APPROVAL | FAILED | NEEDS_REVIEW | CANCELLED. PENDING → SKIPPED when every inbound edge is inactive. RETRY_WAIT → READY at due time; WAITING_APPROVAL → SUCCEEDED or FAILED/CANCELLED per policy. An approval approves one exact action payload, not all future writes. Persist all transitions; invalid transitions rejected. Terminal states never overwritten by stale workers.

### Durable dispatch and recovery
1. In DB transaction, create run, node rows and root outbox record. Unique trigger dedupe key. ACK webhook after durable insertion, not after run finishes.
2. Dispatcher claims due outbox records with short locks; enqueues job with deterministic ID (node ID + generation), then marks dispatched. Duplicate enqueue harmless; queue retains no sole copy of required work.
3. Worker atomically claims node READY with attempt/fencing token, lease expiry and attempt record. Duplicate delivery sees state and exits, unless recoverable claim has been advanced by reconciler.
4. Worker executes outside DB transaction; heartbeat extends lease; bounded timeouts. Commit only if fence still matches and state valid, save result, resolve edges, enqueue downstream via outbox transaction.
5. DB reaper scans expired claims, due retry times, pending approvals, and dispatches missing/aged ready work. Increment dispatch generation on recovery; stable logical effect key remains independent of attempts. Late commits rejected. Redis restart can rebuild pending work from DB.
6. External effect ledger writes intent before outbound effect. Use provider idempotency key where supported; use deterministic correlation marker/lookup for supported GitHub operations. If response is lost and provider cannot confirm outcome, mark NEEDS_REVIEW, don't blindly repeat. Fencing prevents stale DB updates, not external side effects. Never claim universal exactly-once.
7. Retry policy: bounded attempts, exponential backoff + jitter, honor Retry-After, classify 429/temporary 5xx/network vs validation/auth/permanent; unsafe ambiguous writes require reconciliation. DB owns logical retries, queue manages transport failures; avoid multiplying retry layers.
8. Dead-letter records expose permanent failure and manual rerun/review; preserve original history.

### Approval lifecycle
Create pending approval record and canonical proposed action hash in same transaction as WAITING_APPROVAL. Send notification without secret. Authenticated reviewer explicitly approves/rejects exact payload within expiry. Atomically compare status=PENDING, tenant membership/role, hash and expiry, record actor/audit event. Approval persists across restart and schedules only permitted action; duplicate decisions conflict. Changed proposals invalidate old approvals; expiry fails or cancels per policy. Signed links if implemented navigate to authenticated confirmation, not action via GET.

### Agent harness
Input → load policy and bounded context → budget check → provider request → validate structured response → final output OR allowed tool request → schema validation and scope check → approval when write required → tool execution → persist sanitized observation → next iteration until final output/budget/timeout. Persist step records and tool intents with stable keys. Use safe context truncation/summaries, max iterations, max tool calls, output length limit, timeout, model/provider allowlist, per-run/workspace/global quotas. Never silently turn failures into fabricated AI responses. Mock provider used explicitly only for testing/demo. Handle MCP capabilities through allowlisted servers/tools, validate input/output, treat tool results and issue content as untrusted data; secrets never enter prompt. Read-only MCP tools initially; privileged actions through approved connector policy. Live AI quality is evaluated separately from deterministic fixtures.

## 6. Data model

All tenant tables carry workspace ID; composite references or equivalent DB constraints prevent relationships across tenants. Primary keys UUIDs (or consistently chosen equivalent), timestamps UTC, status enums or validated states. All state transitions transactional. Prisma migrations include necessary SQL for checks/partial unique indexes if unsupported by schema syntax.

| Entity | Essential fields / constraints |
|---|---|
| User | id, email normalized unique, passwordHash, createdAt |
| Session | id, userId, tokenHash unique, expiresAt, revokedAt |
| Workspace | id, name, slug unique or unique per owner, createdAt |
| Membership | workspaceId, userId, role; unique pair |
| Workflow | id, workspaceId, name, draft JSON, revision (optimistic lock), activeVersionId, archivedAt |
| WorkflowVersion | id, workspaceId, workflowId, version, definition JSON, digest, publishedAt; unique workflow/version; immutable |
| Trigger | id, workspaceId, workflowId, type, config, enabled, nextDueAt, timeZone; secretRef |
| WebhookDelivery | id, workspaceId, source, connectionId, externalDeliveryId, receivedAt, sanitized payload; unique source/connection/delivery |
| WorkflowRun | id, workspaceId, workflowVersionId, triggerId, triggerDedupeKey, status, idempotencyKey, parentRunId, input JSON, timestamps, cancelRequestedAt |
| NodeRun | id, workspaceId, runId, nodeId, status, output, error, dispatchGeneration, fence, leaseUntil, nextAttemptAt; unique run/node |
| EdgeRun | workspaceId, runId, fromNodeId, toNodeId, port, state; unique run/edge |
| NodeAttempt | id, workspaceId, nodeRunId, attemptNo, fence, start/end, status, errorCode; unique node/attemptNo |
| Outbox | id, workspaceId, kind, aggregateId, generation, payload, status, availableAt, claimUntil, attempts; unique kind/aggregate/generation |
| Effect | id, workspaceId, nodeRunId, logicalEffectKey, requestDigest, status, externalRef, outcome; unique workspace/key |
| Approval | id, workspaceId, nodeRunId, proposalHash, redacted proposal, status, expiresAt, actorId, decidedAt; one active approval per proposal |
| Credential | id, workspaceId, type, label, ciphertext, nonce, authTag, keyVersion, metadata, createdAt |
| AgentStep | id, workspaceId, nodeRunId, stepIndex, kind, provider, model, sanitized input/output, tokens, state; unique node/stepIndex |
| UsageReservation | id, workspaceId, logicalCallKey, provider, request/token reserve, status; unique logicalCallKey; quota updates atomic |
| ExecutionEvent | id, workspaceId, runId, seq, type, redacted data, createdAt; unique run/seq |
| AuditEvent | id, workspaceId, actorId/service, action, resourceId, redacted metadata, createdAt |
| EvaluationCase/Result | id, datasetVersion, input, expected, actual, metrics, provider/model, timestamps |

Indexes: memberships(userId,workspaceId); workflows(workspaceId,updatedAt); runs(workspaceId,createdAt desc), (workspaceId,status,createdAt); nodeRuns(status,nextAttemptAt), (status,leaseUntil); outbox(status,availableAt); trigger(enabled,nextDueAt); approvals(workspaceId,status,expiresAt); executionEvents(runId,seq); audit(workspaceId,createdAt). Enforce dedupe trigger+occurrence and manual scoped Idempotency-Key with request fingerprint; reject same key with different payload. WorkflowRun → immutable version. Never delete versions referenced by runs. Retention policy and bounded payloads; no raw secrets in event/output history.

```mermaid
erDiagram
  USER ||--o{ SESSION : has
  USER ||--o{ MEMBERSHIP : joins
  WORKSPACE ||--o{ MEMBERSHIP : contains
  WORKSPACE ||--o{ WORKFLOW : owns
  WORKFLOW ||--o{ WORKFLOW_VERSION : publishes
  WORKFLOW ||--o{ TRIGGER : configures
  WORKFLOW_VERSION ||--o{ WORKFLOW_RUN : executes
  TRIGGER o|--o{ WORKFLOW_RUN : starts
  WORKFLOW_RUN ||--o{ NODE_RUN : contains
  WORKFLOW_RUN ||--o{ EDGE_RUN : tracks
  WORKFLOW_RUN ||--o{ EXECUTION_EVENT : records
  NODE_RUN ||--o{ NODE_ATTEMPT : attempts
  NODE_RUN ||--o{ EFFECT : produces
  NODE_RUN ||--o{ APPROVAL : awaits
  NODE_RUN ||--o{ AGENT_STEP : records
  WORKSPACE ||--o{ CREDENTIAL : protects
  WORKSPACE ||--o{ AUDIT_EVENT : records
  WORKSPACE ||--o{ OUTBOX : dispatches
```

## 7. REST API contract

Prefix /api/v1. All workspace routes derive actor from session and authorize workspace membership, not client-provided role. JSON error: {error:{code,message,requestId,details?}}; sanitized internal failures. Pagination cursor and bounded limit on listings. Use 400 malformed, 401 unauthenticated, 403 forbidden (or consistent 404 for inaccessible resources), 409 state/idempotency conflict, 422 validation, 429 limit, 503 dependency unavailable. Return 202 for asynchronous run starts.

| Verb | Path | Purpose |
|---|---|---|
| POST | /auth/register, /auth/login, /auth/logout | Auth (separate endpoints) |
| GET | /auth/me | Current session |
| GET/POST | /workspaces | List/create |
| GET/POST | /workspaces/:wid/members | List/add members |
| PATCH/DELETE | /workspaces/:wid/members/:uid | Role/revoke |
| GET/POST | /workspaces/:wid/workflows | List/create |
| GET/PATCH/DELETE | /workspaces/:wid/workflows/:id | Read/edit draft/archive |
| POST | /workspaces/:wid/workflows/:id/validate | Validate draft/config |
| POST | /workspaces/:wid/workflows/:id/publish | Immutable version |
| GET | /workspaces/:wid/workflows/:id/versions | Version history |
| POST | /workspaces/:wid/workflows/:id/runs | Manual trigger, Idempotency-Key |
| POST | /workspaces/:wid/workflows/:id/triggers | Configure trigger |
| POST | /webhooks/github/:connectionId | Raw-body HMAC verification; scope installation/repo; dedupe delivery |
| GET | /workspaces/:wid/runs | Filter/paginate |
| GET | /workspaces/:wid/runs/:rid | Status, node/attempt summaries |
| GET | /workspaces/:wid/runs/:rid/events | SSE, cursor/Last-Event-ID + resync |
| POST | /workspaces/:wid/runs/:rid/cancel | Cooperative cancel |
| POST | /workspaces/:wid/runs/:rid/rerun | New immutable-version run; no implicit write replay |
| GET | /workspaces/:wid/approvals | Pending approvals |
| POST | /workspaces/:wid/approvals/:aid/decision | Approve/reject with proposalHash |
| GET/POST | /workspaces/:wid/credentials | Safe metadata / encrypted credential creation |
| DELETE | /workspaces/:wid/credentials/:cid | Revoke/delete under policy |
| GET | /workspaces/:wid/usage, /workspaces/:wid/metrics-summary | Usage and metrics |
| GET | /health/live, /health/ready | Health; readiness checks dependencies |

Example manual run request: {versionId:"published-version-id", input:{...}} with scoped Idempotency-Key header. Response 202 {runId,status:"QUEUED",versionId}. Publishing accepts expectedDraftRevision; stale update 409. SSE is read-only authenticated; resume from durable cursor and fall back to snapshot on gaps. OpenAPI contract and typed client generated/checked against schemas.

## 8. Security, AI safety and zero-cost policy

- Passwords: established Argon2id library, no plaintext; opaque random session tokens stored hashed, HttpOnly/Secure (local exception documented), SameSite and CSRF on unsafe methods, session expiry/revocation. Rate limiting; safe login messages. No public demo credential exposure.
- Authorization: owner manages workspace/membership/credentials; editor edits/publishes/runs; approver decides scoped proposals; viewer reads allowed redacted data. Privileges explicit; only authorized actors access actions. Protect last owner.
- Secrets: AES-256-GCM with unique nonce per encryption, authentication tag, associated data binds credential tenant/id/type, key version; master key injected via environment, excluded from Git. Rotation path and no plaintext logs or UI readback. GitHub App install auth preferred; controlled dev fallback only if separately documented and scoped.
- Webhook: validate raw bytes and SHA-256 HMAC using constant-time compare; check event/install/repo mapping, dedupe delivery ID; body size and rate caps. Signed incoming payload does not grant AI permission.
- HTTP/SSRF: allowlisted hosts/protocols, reject private/link-local/loopback/metadata endpoints in connector, revalidate DNS and redirects, timeouts, size limit; disable arbitrary target URLs for public guest. Explicit trusted local MCP endpoint allowlist separately; do not expose network proxy.
- Prompt injection: issue body, retrieved docs and tool outputs are untrusted; model cannot override tool allowlist, tenant scope or approvals. Tool input schemas and policy checked server-side; secrets excluded from model context; no arbitrary shell/code execution. Treat output as data, not executable markup.
- AI quotas: fail closed at configured limit; no payment method or paid-tier fallback. Reserve usage atomically before requests, reconcile actual usage; conservative limits when usage uncertain. Free hosted provider terms and limits recheck before enabling; never send confidential data to provider where terms are unsuitable. Local Ollama hardware/license check and mock provider fallback.
- Demo: fixtures visibly labeled, hard rate/concurrency/time limits, isolated seed workspace, no outbound GitHub writes/Slack or arbitrary HTTP for anonymous guests.
- Observability: redact secrets and sensitive fields before logging; sanitize errors; retain only required data. Protect metrics endpoint, bound label cardinality (no run IDs as labels), use trace IDs in logs.

## 9. Technology and deployment

TypeScript, Next.js, Tailwind/shadcn, React Flow, NestJS, PostgreSQL/Prisma, Valkey/BullMQ (verify compatibility), Zod, MCP TypeScript SDK, SSE, pnpm workspaces, Vitest/Jest, Playwright, Testcontainers, k6, OpenTelemetry, Prometheus/Grafana, Docker Compose, GitHub Actions free usage. Pin versions at setup after compatibility checks. Provider adapters Gemini/Groq/Ollama/mock. No mandatory external services for local feature demonstration; use fixture endpoints where live integration requires credentials. Distinguish live external integration tests from fixtures.

Canonical local Compose: web, api, worker(s), scheduler, postgres, valkey; optional local Ollama and telemetry profile. Health checks and persistent volumes; migrations and deterministic seed. Multiple worker replicas in failure tests. Local UI access and demo recording. Optional hosted frontend/API subject to eligible free service terms and capability; never add card/payment upgrade. If always-on hosting cannot be guaranteed, deliver reliable local demo and static sanitized showcase. Public hosting is not a startup launch requirement. A static showcase is not presented as a live full engine.

## 10. Verification matrix

| Test | Evidence |
|---|---|
| Graph valid/invalid/cycle/duplicate/condition/join | unit tests including skipped branch and simultaneous completions |
| Duplicate trigger/manual key mismatch | integration tests, one run per key, 409 on changed input |
| Database+queue failure between commit/enqueue | outbox recovery test |
| Worker death after claim | stop container, recover lease, verify final state |
| Worker dies after external write before DB commit | fake provider with effect lookup; reconcile or quarantine ambiguous outcome |
| Late stale-worker update | fencing test, rejected commit |
| Queue loss and restore | recreate dispatch from DB; no lost eligible node |
| Retry after 429 vs permanent 400 | fake clock, Retry-After and attempt ceiling |
| Approval pause/restart/expiry/duplicate/role | integration tests and E2E approval flow |
| Concurrent quota reservation | race test; limit preserved |
| Provider malformed output/timeout/429 | adapter tests and bounded fallback |
| Prompt injection/tool denial/SSRF | policy and negative security tests |
| Cross-tenant object/credential/approval access | two-workspace negative tests |
| Workflow updated while running | immutable version remains unchanged |
| Cancel during running external call | cooperative stop and uncertain-effect handling |
| SSE reconnect | E2E cursor/resync |
| Full primary scenarios | E2E via deterministic fixtures plus authorized live smoke tests where possible |
| Performance and recovery | k6 local measurements, concurrency, percentiles, error and recovery reports |
| AI quality | labeled dataset ~100 issues, versioned criteria/classification accuracy/F1; output/schema pass rate, latency/tokens, failure rates; no fabricated accuracy |
| Reproducibility | fresh Docker Compose setup, migration/seed, CI and documented commands |

CI: lint, formatting, type-check, unit/integration tests, build; E2E on appropriate pipeline with local DB/queue. Test coverage target ≥80% critical engine logic. Record actual metrics and limitations. No claiming achieved results from aspirational targets.

## 11. Ten-day delivery plan (tight, not guaranteed)

| Date | Critical milestone | Gate |
|---|---|---|
| Dec 25 | Baseline specification; setup monorepo/infra | install, health, schema migration, CI |
| Dec 26 | Auth/workspaces; contracts and graph validation | tenant tests; validated published graph |
| Dec 27 | Run engine, outbox/worker, conditions/joins | execute via API; concurrency and branch tests |
| Dec 28 | Visual builder and execution dashboard | one workflow authored and run through UI |
| Dec 29 | Manual/schedule/webhook triggers, connectors | two end-to-end fixture workflows + scoped smoke tests |
| Dec 30 | Agent runtime, LLM adapters & MCP | bounded tool loop, quota/policy tests |
| Dec 31 | Human approvals, replay, durable recovery | pause/restart/approve; crash and duplicate tests |
| Jan 1 | Security and observability/evaluation | negative tests, trace/log dashboard, eval baseline |
| Jan 2 | Full integration, E2E, k6, Docker deployment | clean-machine reproduction and actual measurements |
| Jan 3 | Documentation, final demo, GitHub, resume/interview notes | acceptance matrix and limitations reviewed |

Parallelize independent development where supported by the workflow, but avoid competing edits to shared contracts. Continuous testing and documentation daily. If milestone slips, report the risk and discuss timing openly; do not silently cut agreed features or compromise safety. A full implementation at these standards in ten days is ambitious, especially without knowing hardware or daily hours. Optional Jan 4–7 buffer is not silently assumed.

## 12. Next phase — implementation foundation gate

Before adding business logic:
1. Confirm local Windows environment: Node, pnpm, Git, Docker-compatible runtime; check hardware/RAM and disk. Use free tools; no accounts requiring payment.
2. Create a clean Git repository/monorepo (choose final name later; working name temporary). Establish package boundaries, TypeScript strict, formatting/lint, CI.
3. Compose Postgres + Valkey with health checks, env.example (no keys), version pins, persistent volumes; prove BullMQ compatibility with enqueue/consume smoke test.
4. API liveness/readiness and web shell; migrations; seed/test setup; shared contracts.
5. Add ADRs, architecture docs and phase acceptance checklist. Run tests and report actual output, limitations, changed files and next steps. Do not implement entire product in one prompt.

### Interview checkpoints
- Why DAG and not arbitrary cycles? Kahn O(V+E); runtime conditional activation is separate from static cycle checking.
- Why Postgres as durable source of truth? What if enqueue fails after transaction commit?
- Why at-least-once processing? How are idempotency and reconciliation different?
- What does fencing protect? Why cannot fencing guarantee exactly-once effects outside DB?
- Why modular monolith plus workers? How to migrate toward distributed deployment when measured demand warrants?
- How is tenant isolation enforced in API and storage?
- How are AI tools restricted independently from prompts? Why use approval and bounded agents?
- Why choose free/local components? How would deployment change for paying customers?
- What measured benchmark supports a claim, and what are the limitations?

### Technical reference links
- BullMQ idempotent jobs: https://docs.bullmq.io/patterns/idempotent-jobs
- BullMQ stalled jobs: https://docs.bullmq.io/guide/jobs/stalled
- GitHub webhook validation: https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
- React Flow: https://reactflow.dev/learn
- NestJS: https://docs.nestjs.com/
- PostgreSQL: https://www.postgresql.org/docs/
- MCP: https://modelcontextprotocol.io/
- Temporal durable execution: https://docs.temporal.io/
- OWASP: https://owasp.org/

**Status:** Design baseline only. No code, accounts, benchmarks, deployment, or implementation verification completed in this phase. The working name, UI details, exact dependency versions, hosting eligibility, hardware feasibility, and live AI quota availability remain to be confirmed. Design changes must be recorded in ADRs and reviewed against scope, budget, deadline, and tests.
