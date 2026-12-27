# ADR-023: Local k6 Performance Benchmarking and Worker Scaling Methodology

- **Status:** Accepted
- **Date:** 2026-12-27
- **Phase:** Phase 10 — Performance Benchmarking, Scalability, Docker Containerization and Deployment

## Context

Phase 1 defined directional engineering targets (100 lightweight req/s reads, 100 lightweight concurrent DAG submissions, ingestion p95 < 200 ms, controlled recovery < 60 s). Benchmarking on a single developer workstation (Ryzen 5 7530U, 6 cores / 12 threads, 7.31 GB host RAM, Docker Desktop 3.49 GiB RAM limit) must remain reproducible, strictly INR 0, strictly isolated from developer data, and completely honest about resource ceilings.

## Decision

1. **Pinned Containerized Load Generator:** Use pinned `grafana/k6:1.0.0` executed on demand over the isolated Docker bridge network (`flowforge-isolated_isolated_net`). Raw outputs and disposable session contexts live exclusively under gitignored `benchmarks/results/`.
2. **Safety Allowlist:** All k6 scripts validate target URLs against an explicit local allowlist (`127.0.0.1`, `localhost`, `api`, `web`) and refuse any external target.
3. **Full-Path Authenticity:** Benchmarks use real registered accounts, opaque session cookies, CSRF tokens, idempotency keys, and HMAC-SHA256 signed webhooks. Authentication, CSRF, RBAC, rate limiting, quotas, fencing, and approval policies are never disabled to inflate throughput.
4. **Authoritative Database Timing:** k6 captures HTTP arrival-rate throughput, latency percentiles, dropped iterations, and error codes (`409`, `429`). Exact durable execution metrics (end-to-end duration, queue-to-start wait, node execution latency, retries, duplicate node runs, peak simultaneous `RUNNING` runs) are queried directly from the isolated PostgreSQL database (`workflow_runs` and `node_runs`).
5. **Distinguished Workloads:**
   - Lightweight deterministic DAGs are measured separately from mock AI + MCP stdio agentic runs and governed human-approval workflows (human wait time excluded from active engine latency).
   - Worker horizontal scale-out (`--scale worker=1` vs `--scale worker=2`) runs identical workloads back-to-back with identical concurrency limits and reports both throughput and latency.
6. **Honest Reporting & Opt-In CI:** All results—including dropped iterations, 429 rate limits, and local hardware saturation—are published transparently in `docs/benchmarks.md`. k6 load tests remain opt-in/local rather than blocking every PR in CI; CI validates reproducible image builds and a fast isolated Compose smoke test instead.

## Consequences

- **Positive:** Fully reproducible, zero-cost benchmark harness with clear separation between HTTP ingestion latency, queue dispatch lag, and active worker execution time.
- **Limitation:** Single-host loopback benchmarking eliminates WAN latency and shares CPU/RAM across Postgres, Valkey, API, Web, Workers, Scheduler, and k6; results characterize the local Docker Desktop envelope rather than multi-node cloud production capacity.
