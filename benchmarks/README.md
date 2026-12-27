# FlowForge AI — Benchmarks & Recovery Suite

This directory contains the reproducible, strictly local, INR 0 Phase 10 benchmarking and container-recovery suite powered by pinned `grafana/k6:1.0.0` Docker containers.

## Safety Guarantees

- Targets **only** loopback hosts (`127.0.0.1`, `localhost`) or the isolated Compose network (`http://api:4000`).
- Never touches the developer's `flowforge-postgres` (`5433`), `flowforge-valkey` (`6379`), or dev volumes.
- Uses `flowforge-isolated` (`infra/docker-compose.isolated.yml`) with project-scoped volumes, networks, and non-conflicting loopback ports (`13000`, `14000`, `15434`).
- Writes credentials and raw reports exclusively to gitignored `benchmarks/results/`.

## Quick Start

```powershell
# 1. Generate isolated secrets (values are never printed)
pnpm docker:isolated:env

# 2. Build all 5 production container images
pnpm docker:build

# 3. Boot isolated stack (Postgres, Valkey, one-shot migrate, API, Worker, Scheduler, Web)
pnpm docker:isolated:up

# 4. Run full deployment smoke test via Next.js runtime proxy
node benchmarks/smoke-deployment.mjs

# 5. Provision isolated benchmark fixtures
node benchmarks/setup.mjs

# 6. Execute Scenarios 1–6 via pinned grafana/k6:1.0.0
pnpm bench:run

# 7. Execute container-level recovery Experiments A–D
pnpm bench:recovery

# 8. Clean up fixtures and tear down isolated containers/volumes
node benchmarks/teardown.mjs
pnpm docker:isolated:down
```

## Scenarios

| Script                              | Description                                                                                                                                        |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scenarios/01-auth-reads.js`        | Authenticated workflow & execution list reads at 10, 25, 50, and 100 req/s (`constant-arrival-rate`).                                              |
| `scenarios/02-ingestion-latency.js` | Manual trigger, duplicate idempotency key, and HMAC-SHA256 signed webhook ingestion (p95 target < 200 ms).                                         |
| `scenarios/03-concurrent-dags.js`   | 10, 25, 50, and 100 concurrent submissions of lightweight deterministic DAGs with PostgreSQL drain/timing audit.                                   |
| `run-benchmarks.mjs` (Scenario 4)   | Representative mock AI + MCP stdio triage runs and governed approval + fixture effect runs (human pause excluded).                                 |
| `run-benchmarks.mjs` (Scenario 5)   | Worker horizontal scale-out comparison: `--scale worker=1` vs `--scale worker=2` on identical 40-run bursts.                                       |
| `scenarios/06-sustained-burst.js`   | Sustained baseline (2 req/s) → burst (15 req/s) → recovery (2 req/s) with CPU/RAM, DB connection, and Valkey memory sampling.                      |
| `recovery-experiments.mjs`          | Container-level fault tests: A (worker lease recovery), B (scheduler restart), C (Valkey outage + `FLUSHALL`), D (approval pause across restarts). |
