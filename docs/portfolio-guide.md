# FlowForge AI — Portfolio Guide

## One-Line Description

An original, self-hostable engineering-operations automation platform built with a custom durable DAG execution engine, bounded agentic AI + MCP runtime, exact-action human approvals, and production-grade reliability verification.

## Short GitHub Repository Description

> Self-hostable agentic workflow & durable DAG execution platform (TypeScript, NestJS, Next.js, PostgreSQL, Valkey/BullMQ, MCP, React Flow, OpenTelemetry) — built with lease fencing, transactional outbox, exact-action approvals, and INR 0 local ops.

## 30-Second Elevator Pitch

> "FlowForge AI is an original engineering-operations automation platform — not an API wrapper or n8n clone. I designed and built a custom durable DAG execution engine backed by PostgreSQL as the authoritative state store, a transactional outbox with BullMQ/Valkey transport, monotonic fencing tokens, and external-effect reconciliation. On top of it sit a React Flow visual studio, a bounded AI agent runtime using the real Model Context Protocol (MCP) stdio SDK with atomic token quotas, and cryptographic exact-action human approvals before sensitive writes."

## Two-Minute Technical Explanation

1. **Problem:** Automating engineering ops (issue triage, release reports, incident checks) with LLM agents fails in production when workflows lack durable recovery, double-execute external mutations after crashes, leak secrets into prompts, or trust agents with unreviewed write permissions.
2. **Core Engine:** FlowForge separates static validation (**Kahn's `O(V+E)` topological sort** + strict Zod config schemas, no `eval`) from runtime scheduling (`ACTIVE`/`INACTIVE`/`UNRESOLVED` edges, `SKIPPED` BFS cascade, deterministic joins). PostgreSQL holds authoritative state (`WorkflowRun`, `NodeRun`, `EdgeRun`, `NodeAttempt`, `Outbox`, `ExecutionEvent`). A dedicated scheduler dispatches outbox rows (`SKIP LOCKED`) to BullMQ/Valkey; workers claim nodes with advisory-lock per-workspace concurrency limits, lease heartbeats, and monotonic fencing tokens so stale workers cannot overwrite newer state.
3. **Reliability & Governance:** External writes record durable `Effect` intents before transmit and reconcile read-only after crashes (quarantining ambiguous outcomes as `NEEDS_REVIEW` instead of blind resend). Sensitive writes pause durably at `WAITING_APPROVAL` (holding zero worker leases) until an authorized `OWNER`/`APPROVER` submits the matching canonical SHA-256 `proposalDigest`.
4. **AI & MCP:** Supports `gemini`, `groq`, `ollama`, and explicitly labeled `mock` providers behind a normalized interface. Uses the official `@modelcontextprotocol/sdk` over stdio for allowlisted read-only tools, enforces atomic PostgreSQL token/request quotas with conservative `SETTLED_UNKNOWN` settlement, and evaluates honestly offline (`v1: 96.0%`, `v2: 52.8%` mock accuracy; `LIVE MODEL QUALITY: NOT VERIFIED`).
5. **Verification:** 121 unit tests (`87.01%` engine statement coverage), 73 live integration tests, 5 Playwright E2E specs, 4 child-worker `SIGKILL` crash experiments, 4 container-level recovery experiments (`2.66–9.04 s`), k6 load benchmarks, Gitleaks staged-index secret scanning, Trivy 5-image scans (`0` fixable CVEs), and a 5-job GitHub Actions CI pipeline — all at **INR 0**.

---

## Core Resume Bullets (3 Concise, Evidence-Backed Bullets)

- Architected and built **FlowForge AI**, a self-hostable TypeScript monorepo (`Next.js`, `NestJS`, `PostgreSQL 17`, `Prisma 7`, `Valkey`/`BullMQ 6`) with a custom durable DAG execution engine using Kahn's `O(V+E)` validator, transactional outbox (`SKIP LOCKED`), monotonic lease fencing, and external-effect reconciliation (`NEEDS_REVIEW`), achieving `87.01%` critical engine statement coverage and `2.66–9.04 s` container failure recovery across Valkey flush and worker crash experiments.
- Engineered a **governed agentic AI runtime** integrating the official `@modelcontextprotocol/sdk` over stdio for allowlisted read-only tools, checkpointed `AgentStep` crash recovery, atomic PostgreSQL token/request quotas with conservative `SETTLED_UNKNOWN` settlement, and exact-action SHA-256 `proposalDigest` human approvals enforced inside the worker authorization boundary.
- Hardened and benchmarked the platform end-to-end with AES-256-GCM credential vaulting, DNS-pinned SSRF protection, raw-body HMAC webhooks, hardened Next.js runtime proxy, OpenTelemetry/Prometheus/Grafana (`5/5` per-replica targets `up`), digest-pinned Gitleaks CI scanning, Trivy-remediated non-root Docker images (`0` fixable CVEs), and k6 load tests (`100.01 req/s` reads, `80.73 ms` manual / `66.47 ms` webhook ingestion `p95`, `121` unit + `73` integration + `5` Playwright E2E tests).

---

## Role-Tailored Resume Bullets

### Software Engineer / Backend Engineer

- Built a PostgreSQL-authoritative distributed workflow engine (NestJS API, BullMQ workers, scheduler) implementing transactional outbox dispatch, advisory-lock per-workspace concurrency control, lease heartbeats, monotonic fencing tokens, and read-only effect reconciliation (`0` duplicates across `160` multi-workspace runs and child-worker `SIGKILL` crash tests).
- Designed multi-tenant relational schema across 21 Prisma models with composite tenant foreign keys, `BEFORE UPDATE` immutability triggers on published workflow versions, `ON DELETE RESTRICT` historical run references, and dual idempotency (`Idempotency-Key` + SHA-256 fingerprint returning `202` replay or `409` conflict).
- Containerized 5 non-root Docker targets (`node:24.24.0-slim`), eliminated all 22 fixable Trivy `HIGH` advisories by stripping unused base-image `npm`/`corepack`, hardened a runtime Next.js proxy (`403`/`400`/`413`/`504` defenses), and verified `100.01 req/s` reads and `66–81 ms` ingestion `p95` with k6.

### AI Engineer

- Implemented a normalized multi-provider LLM abstraction (`Gemini`, `Groq`, `Ollama`, `mock`) with Zod structured-output validation, explicit capability checks, bounded fallback chains, and atomic PostgreSQL token/request quota reservations (`SETTLED_UNKNOWN` settlement on mid-call crashes).
- Built a durable checkpointed agent harness (`DurableAgentRunner`) with official MCP stdio client/server (`flowforge-ops` read-only tools), prompt-injection trust boundaries isolating untrusted issue/tool text from system policy, and SHA-256 exact-action human approval gating before sensitive mutations.
- Created a versioned offline evaluation suite separating regression baseline (`v1.0.0`, 30 cases, `96.0%` mock accuracy) from an independently labeled stress set (`v2.0.0`, 126 cases, `52.8%` mock accuracy, `100%` schema & adversarial safety) while explicitly disclosing `LIVE MODEL QUALITY: NOT VERIFIED`.

### Forward Deployed Engineer (FDE)

- Delivered an end-to-end engineering-operations platform with React Flow visual authoring, signed GitHub webhooks, UTC cron schedules, AES-256-GCM encrypted credentials with zero-downtime key rotation, exact-action approval queues, and live unbuffered SSE execution timelines across 12 Next.js routes.
- Built reproducible isolated Docker Compose deployment, `pg_dump`/`psql` backup-restore verification, self-signed TLS production auth proof, Prometheus, Grafana, and Jaeger per-replica observability, and a 10-minute customer-style demo guide covering AI issue triage, parallel engineering reports, and failure recovery.
- Documented every architectural decision across 23 ADRs, a STRIDE threat model, release runbook, honest benchmarking limitations (including single-workspace vs multi-workspace scaling trade-offs), and a zero-cost security/CI pipeline (Gitleaks + Trivy + Playwright E2E).

---

## Most Important Engineering Contributions

1. **Original Durable Execution Engine** (`packages/engine`, `apps/worker`, `apps/scheduler`) — NOT delegated to Temporal/Inngest.
2. **Defense-in-Depth Approval & Connector Trust Boundary** — caller cannot forge an `approvedProposal` object; authority originates strictly from the persisted DB decision transactionally consumed with credential version checks.
3. **Honest Reliability & Failure Injection** — real child-worker `SIGKILL` tests, Valkey `FLUSHALL` recovery, single- vs multi-workspace scaling transparency, and exact Trivy OS CVE accounting.
4. **Full-Stack Craft Without Paid Dependencies** — INR 0 spent across 11 phases, 21 relational tables, 23 ADRs, 5-job CI.

## How FlowForge AI Differs From Ordinary API-Wrapper AI Projects

| Typical AI Wrapper                               | FlowForge AI                                                                                             |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Single stateless LLM call inside a route handler | Multi-process durable execution engine (`API` + `Worker` + `Scheduler`)                                  |
| No crash recovery or idempotency                 | Transactional outbox, monotonic fencing tokens, checkpointed `AgentStep`s, `NEEDS_REVIEW` reconciliation |
| Trusts LLM to call arbitrary write tools         | Read-only MCP allowlist + exact-action SHA-256 `proposalDigest` human approval gate                      |
| Hardcoded API keys / fabricated accuracy metrics | AES-256-GCM vault + Gitleaks staged-index CI + honest v1/v2 eval disclosure (`NOT VERIFIED` live)        |
| "Works on my machine"                            | 5 hardened non-root Docker images (`0` fixable CVEs), k6 benchmarks, Playwright E2E, runbook             |

## Honest Project Limitations

- Portfolio project — **zero** commercial users, revenue, production traffic, or enterprise SLA.
- **LIVE MODEL QUALITY: NOT VERIFIED** (offline mock evaluation only).
- Live external writes, hosted AI providers, and Ollama remain disabled by default under INR 0.
- Email verification, password reset via email, and enterprise SSO are not implemented.
- Universal exactly-once external side effects are **not** claimed.
- Upstream Debian `12.15` OS layer retains 11 `HIGH` + 1 `CRITICAL` (`zlib1g` `will_not_fix`) unfixed CVEs.
