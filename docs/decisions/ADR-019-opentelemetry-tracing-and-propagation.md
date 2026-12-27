# ADR-019: OpenTelemetry Tracing and W3C Context Propagation

- **Status:** Accepted (Phase 9)
- **Date:** 2026-12-27

## Context

FlowForge AI executes workflows asynchronously across separate processes:

1. `apps/api` accepts HTTP requests and writes durable `workflow_runs`, `node_runs`, and `outbox` rows in PostgreSQL.
2. `apps/scheduler` claims `outbox` rows and publishes BullMQ jobs into Valkey.
3. `apps/worker` consumes BullMQ jobs, executes deterministic/connector/AI/approval nodes, and writes terminal state back to PostgreSQL.

Without correlated distributed tracing, diagnosing latency, retry amplification, or approval-pause transitions across processes requires manual timestamp correlation.

## Decision

1. **Extend `@flowforge/telemetry`** using pinned, Apache-2.0 OpenTelemetry v3 SDK packages (`@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.2.0`, `@opentelemetry/exporter-trace-otlp-http@0.303.0`, `@opentelemetry/context-async-hooks@3.2.0`, `@opentelemetry/core@3.2.0`, `@opentelemetry/resources@3.2.0`, `@opentelemetry/semantic-conventions@1.45.0`).
2. **W3C `traceparent` persistence & validation:** Store nullable `trace_id` and `traceparent` on `workflow_runs` (Migration #9). Externally supplied `traceparent` headers are strictly validated via `parseValidTraceparent()` (rejecting malformed values and all-zero trace/span IDs) and are **never** trusted for authentication, authorization, or tenant routing.
3. **Async continuation semantics:**
   - First execution attempt (`attemptNo === 1`) uses a **parent-child relationship** extracted from the persisted/propagated W3C `traceparent` so the initial `API -> Outbox -> Worker` flow renders as a single correlated trace.
   - Retries and lease recoveries use **Span Links** back to the original run `traceparent` rather than holding long-lived spans open across retries or human approval pauses.
4. **No long-lived paused spans:** `humanApproval` pauses and `RETRY_WAIT` transitions end their current span immediately upon committing durable PostgreSQL state.
5. **Fault isolation & safety:** `FaultIsolatingExporter` catches all OTLP export failures, timeouts (3s), and unreachable endpoints so telemetry outages never break or delay workflow execution. All span attributes pass through `sanitizeSpanAttributes()`, dropping sensitive keys and redacting secret patterns with bounded value length (256 chars) and attribute count (32).
6. **Zero-cost optional local backend:** Tracing defaults to `OTEL_ENABLED=false` and exports via OTLP/HTTP to a loopback-bound local Jaeger v2 (`jaegertracing/jaeger:2.9.0`) container under the optional `monitoring` Docker Compose profile.

## Consequences

- **Positive:** End-to-end correlated traces across API, Scheduler Outbox, Worker, MCP, and AI calls with zero impact when telemetry is disabled or offline.
- **Negative:** Slight schema addition (`trace_id`, `traceparent` nullable columns on `workflow_runs`) and small memory overhead when `OTEL_ENABLED=true`.
- **Risk mitigated:** Trace spoofing cannot grant access; secret headers, cookies, credentials, prompts, and unbounded payloads are never exported.
