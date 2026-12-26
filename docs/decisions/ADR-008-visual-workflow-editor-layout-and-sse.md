# ADR-008: Visual Workflow Editor, Layout Separation, and PostgreSQL-Backed SSE Streaming

- **Status:** Accepted
- **Date:** 2026-12-26
- **Phase:** Phase 5 — Visual Workflow Builder & Real-Time Execution Visualization
- **Supersedes:** None (extends ADR-006 Workflow Graph/RBAC and ADR-007 Durable Execution Engine)

## Context

Through Phase 4, FlowForge AI gained a custom durable DAG execution engine, optimistic draft revisions, immutable published workflow versions with canonical SHA-256 digests, transactional outbox dispatch, leased BullMQ workers, and cursor-paginated `execution_events`. However:

1. Workflow editing was JSON-only, without visual DAG construction, typed node configuration forms, or immediate connection feedback.
2. Execution inspection relied on periodic polling of JSON endpoints rather than low-latency streaming over the existing `execution_events` cursor contract.
3. Node positions and viewport metadata had no storage column separate from the executable workflow definition.

We must add a professional visual workflow studio and real-time execution graph at **zero financial cost (INR 0)** without rewriting the Phase 4 execution engine or mutating historical workflow digests.

## Decisions

### 1. Open-Source React Flow (`@xyflow/react`) Visual Studio

- Adopt `@xyflow/react` `13.1.0` (MIT-licensed core library; zero paid React Flow Pro features or commercial templates).
- Keep FlowForge AI's original dark developer-tool visual identity (amber accent `#f59e0b`, teal `#14b8a6`, slate surfaces).
- Retain a secondary canonical JSON drawer for developer inspection and direct editing.
- Reuse `NODE_REGISTRY_SPEC` and Zod schemas from `@flowforge/contracts` as the single source of truth for all 13 registered node types (full typed forms for the 5 deterministic executable nodes; schema-backed pending-runtime forms for the remaining 8 using `credentialRef` only — never raw secrets).

### 2. Pure Adapter & Canonical Graph Boundary

- Place all UI↔domain translation inside `apps/web/src/lib/workflow-canvas-adapter.ts`:
  - `workflowToCanvas(definition, layout?)`: hydrates React Flow nodes/edges and falls back to Kahn `O(V+E)` deterministic layered auto-layout when `layout` is null (older workflows).
  - `canvasToWorkflow(nodes, edges, viewport?)`: emits canonical `{ schemaVersion: 1, nodes, edges }` plus a separate `WorkflowLayout`, stripping temporary UI state (`selected`, `hasError`, dimensions, handle objects).
  - `validateCanvasConnection(...)`: immediate UI guard preventing self-loops, duplicates, invalid ports, inbound edges on triggers, outbound edges on output nodes, edge-limit overflow, and cycles via BFS reachability. The backend DAG validator remains the final publishing authority.

```mermaid
flowchart LR
  subgraph UI["React Flow UI State"]
    RFN["FlowCanvasNode[]\n(selected, position, hasError)"]
    RFE["FlowCanvasEdge[]\n(smoothstep, handle IDs)"]
  end
  subgraph Adapter["Pure Adapter (workflow-canvas-adapter.ts)"]
    C2W["canvasToWorkflow()"]
    W2C["workflowToCanvas()"]
    VAL["validateCanvasConnection()"]
    LAY["computeDeterministicLayout()"]
  end
  subgraph Canonical["Canonical Domain Contracts"]
    DEF["WorkflowDefinition\n{ schemaVersion: 1, nodes, edges }"]
    META["WorkflowLayout\n{ schemaVersion: 1, nodes: {id:{x,y}}, viewport }"]
  end
  RFN --> C2W
  RFE --> C2W
  C2W --> DEF
  C2W --> META
  DEF --> W2C
  META --> W2C
  LAY --> W2C
  W2C --> RFN
  W2C --> RFE
  VAL -.-> RFE
```

### 3. Separate Nullable Layout Metadata (Digest Invariance)

- Add nullable `draft_layout` (`JSONB`) on `workflows` and nullable `layout` (`JSONB`) on `workflow_versions` via incremental migration `20261226230000_phase5_workflow_layout`.
- Never include `draft_layout` or `layout` in the canonical SHA-256 `digest` calculation. Dragging nodes around the canvas updates layout metadata without changing executable semantics or the published digest.
- Preserve all prior migrations and historical published versions untouched; workflows published before Phase 5 simply have `layout: null` and render via `computeDeterministicLayout`.
- On run creation and detail retrieval (`GET /api/v1/workspaces/:wid/runs/:rid`), return the pinned immutable `workflowVersionDefinition` and `workflowVersionLayout` so the execution graph never displays edits from the mutable draft.

```mermaid
erDiagram
  WORKFLOWS {
    uuid id PK
    uuid workspace_id FK
    int draft_revision
    jsonb draft_definition "Executable graph"
    jsonb draft_layout "Nullable UI positions"
    uuid active_version_id FK
  }
  WORKFLOW_VERSIONS {
    uuid id PK
    uuid workspace_id FK
    uuid workflow_id FK
    int version
    jsonb definition "Immutable executable graph"
    jsonb layout "Nullable UI snapshot"
    text digest "SHA-256 of definition ONLY"
  }
  WORKFLOW_RUNS {
    uuid id PK
    uuid workspace_id FK
    uuid workflow_id FK
    uuid workflow_version_id FK "Pinned ON DELETE RESTRICT"
    text status
  }
  WORKFLOWS ||--o{ WORKFLOW_VERSIONS : publishes
  WORKFLOW_VERSIONS ||--o{ WORKFLOW_RUNS : executes
```

### 4. Bounded PostgreSQL-Backed SSE Streaming

- Preserve the JSON cursor endpoint `GET /api/v1/workspaces/:wid/runs/:rid/events`.
- Add `GET /api/v1/workspaces/:wid/runs/:rid/events/stream` implemented in `apps/api/src/runs/runs-sse.service.ts` and proxied through an unbuffered Next.js App Router Node.js Route Handler (`apps/web/src/app/api/v1/workspaces/[wid]/runs/[rid]/events/stream/route.ts`) to maintain same-origin cookie auth with zero token query parameters.
- Key guarantees:
  - **Source of truth:** PostgreSQL `execution_events` only; zero authoritative in-memory history.
  - **Zero open DB transactions** while streaming; bounded short `findMany` batch reads (`SSE_BATCH_SIZE = 50`).
  - **Cursor precedence:** `Last-Event-ID` HTTP header overrides `?afterSeq=`, defaulting to `0`. Durable event `seq` is emitted as the SSE `id:`.
  - **Heartbeats:** `: heartbeat\n\n` comments carry no `id:` and never advance `Last-Event-ID`.
  - **Periodic re-authorization:** every `SSE_REAUTH_INTERVAL_MS` (`10s` default), re-verifies session validity and workspace `workflows:read` membership; emits `access_revoked` and closes on expiry, logout, or revocation.
  - **Concurrency bounds:** enforces per-user (`SSE_MAX_CONCURRENT_PER_USER = 5`) and global (`SSE_MAX_CONCURRENT_GLOBAL = 100`) active stream limits with HTTP `429`.
  - **Terminal drainage & backpressure:** waits for `drain` when `res.write()` returns `false`; drains any final committed events before emitting `run_terminal` and closing; enforces `SSE_MAX_LIFETIME_MS` (`300s` default).

```mermaid
sequenceDiagram
  autonumber
  participant Browser as Web Client (useRunEventStream)
  participant Proxy as Next.js SSE Route Handler
  participant API as NestJS RunsSseService
  participant DB as PostgreSQL (execution_events)

  Browser->>Proxy: GET .../events/stream?afterSeq=0 (Cookie, Last-Event-ID)
  Proxy->>API: Forward Cookie, Last-Event-ID, X-Request-Id
  API->>DB: Verify run exists + initial session/RBAC guard
  API->>API: Acquire per-user & global stream slot (429 if full)
  API-->>Browser: 200 text/event-stream (no-cache, X-Accel-Buffering: no)
  loop Until terminal / revoke / max_lifetime / client close
    API->>DB: Check session + membership (every reauth interval)
    API->>DB: SELECT execution_events WHERE seq > cursor ORDER BY seq ASC LIMIT batch
    API-->>Browser: id: <seq> / event: execution_event / data: {...}
    opt Idle heartbeat
      API-->>Browser: : heartbeat
    end
  end
  alt Terminal run reached
    API-->>Browser: event: run_terminal
  else Session or membership revoked
    API-->>Browser: event: access_revoked
  end
  API->>API: Release stream slot & close response
```

### 5. Frontend SSE Client State Machine & Fallback Polling

- Pure reducer (`apps/web/src/lib/sse-client.ts`) deduplicates events by `(runId, seq)`, detects sequence gaps, and prevents events for a previous run from mutating a new run's state.
- `useRunEventStream` (`apps/web/src/lib/use-run-event-stream.ts`) hydrates snapshot + cursor on mount, connects `EventSource`, catches up missing events via JSON endpoint on gap detection, refreshes authoritative run detail on event arrival, switches to bounded `2000ms` polling during disconnects with exponential backoff (`computeReconnectBackoffMs`), stops polling immediately on reconnect or terminal status, and tears down cleanly on unmount/logout/navigation.

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Connecting: Hydrate non-terminal run
  Idle --> Closed: Hydrate terminal run
  Connecting --> Connected: EventSource open
  Connecting --> Reconnecting: Stream error
  Connected --> Connected: execution_event (dedup + refresh)
  Connected --> Reconnecting: Network drop (start 2s poll)
  Reconnecting --> Connected: Reconnect succeeds (stop poll)
  Reconnecting --> Closed: Run reached terminal
  Connected --> Closed: run_terminal / stream_end (terminal)
  Connected --> Disconnected: access_revoked
  Reconnecting --> Disconnected: access_revoked
```

### 6. End-to-End Phase 5 Data Flow

```mermaid
flowchart TB
  User["Browser (OWNER / EDITOR / VIEWER)"]
  Web["Next.js 16 App Router\n(Visual Studio + Execution Graph + SSE Proxy)"]
  API["NestJS API\n(Workflows, Dashboard, Runs, RunsSseService)"]
  PG["PostgreSQL 17\n(workflows, workflow_versions, workflow_runs, execution_events, outbox)"]
  Sched["Scheduler\n(Outbox Dispatcher & Recovery)"]
  Valkey["Valkey 8 + BullMQ 6\n(Async Job Transport)"]
  Worker["Distributed Worker\n(Fenced Execution)"]

  User --> Web
  Web -- "Same-origin REST + CSRF" --> API
  Web -- "Same-origin SSE Stream" --> API
  API --> PG
  Sched -- "Claim & Dispatch Outbox" --> PG
  Sched --> Valkey
  Valkey --> Worker
  Worker -- "Claim, Execute, Commit Events" --> PG
  PG -. "Polled batch reads" .-> API
```

### 7. Non-Sensitive Active Workspace Preference

- Store only the non-sensitive `ff_active_workspace_id` string in `localStorage` so workspace selection persists across page refreshes.
- Always validate the stored ID against the server-returned `session.workspaces` membership list; clear stale or unauthorized IDs automatically and on logout. Never store session tokens, cookies, or CSRF secrets in web storage.

## Consequences

- **Positive:** Zero paid dependencies; zero mutation of historical digests; clean separation between visual presentation and executable semantics; resilient live streaming with automatic gap catch-up and polling fallback; full RBAC/session revocation enforcement mid-stream.
- **Trade-offs:** Database-backed SSE polling (`500ms` default) introduces slight latency and periodic lightweight indexed reads per open stream compared to Redis Pub/Sub push hints. Per-user (`5`) and global (`100`) stream caps bound connection load cleanly for single-node/portfolio scale. Valkey wake-up notifications can be layered as a non-authoritative hint in a future phase if needed.
- **Deferred (Phase 6+):** Connectors, AI agent runtime, MCP, approval workflows, and multi-node distributed SSE rate limits remain out of scope for Phase 5.
