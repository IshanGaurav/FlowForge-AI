# FlowForge AI — Phase 10 / 10.1 Performance Benchmarks & Recovery Report

## Environment & Test Isolation

All measurements were collected against the strictly isolated containerized stack (`flowforge-isolated`, `infra/docker-compose.isolated.yml`) using pinned `grafana/k6:1.0.0` over the internal Docker bridge network (`flowforge-isolated_isolated_net`). Zero developer containers, databases, or third-party endpoints were touched.

| Component            | Measured Value                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Operating System     | Microsoft Windows 11 Home Single Language `10.0.26300`                                                                 |
| CPU                  | AMD Ryzen 5 7530U with Radeon Graphics (6 physical cores / 12 logical processors)                                      |
| Host RAM             | `7.31 GB`                                                                                                              |
| Docker Desktop       | Docker `29.10.2`, Compose `v5.8.1`, `linux/x86_64`                                                                     |
| Docker VM Allocation | `12 CPUs`, `3.49 GiB` RAM (`3,742,130,176` bytes)                                                                      |
| Storage Free (C:)    | `123.96 GB / 275.83 GB`                                                                                                |
| Node.js / pnpm       | `v24.24.0` / `12.30.1`                                                                                                 |
| Database / Queue     | PostgreSQL `17.12-alpine` / Valkey `8.1.13-alpine`                                                                     |
| Load Generator       | `grafana/k6:1.0.0` (containerized)                                                                                     |
| Container Limits     | Postgres `512m`, Valkey `192m`, API `512m`, Web `512m`, Worker `384m`, Scheduler `384m`                                |
| Worker Config        | `WORKER_CONCURRENCY=4`, `WORKER_MAX_CONCURRENCY_PER_WORKSPACE=2`, `WORKER_LEASE_DURATION_MS=6000`                      |
| Scheduler Config     | `SCHEDULER_OUTBOX_POLL_INTERVAL_MS=250`, `SCHEDULER_RECOVERY_INTERVAL_MS=1500`, `SCHEDULER_RECONCILE_INTERVAL_MS=2500` |
| Security Controls    | Full auth cookies, CSRF, RBAC, idempotency, rate limits, fencing, and exact-action approvals remained **enabled**      |

## Methodology Note — Concurrency Terminology & Rate Separation

- **100 req/s authenticated read throughput** (Scenario 1) is completely separate from **workflow ingestion p95 latency**, which was measured at **10 manual req/s** and **5 signed webhook req/s** (Scenario 2).
- **100 concurrent submissions** (Scenario 3, `c=100`) means 100 k6 VUs submitted runs simultaneously and 100 outstanding runs were accepted and drained to `SUCCEEDED`. It does **not** mean 100 workflow nodes executed simultaneously: with `WORKER_CONCURRENCY=4` and `WORKER_MAX_CONCURRENCY_PER_WORKSPACE=2`, at most **2 nodes** execute concurrently inside a single workspace on 1 worker (and up to **4–8 nodes** across multiple workspaces).

## Scenario 1 — Lightweight Authenticated Reads

Workload: `constant-arrival-rate` (15 s each) alternating `GET /api/v1/workspaces/:wid/workflows?limit=20` and `GET /api/v1/workspaces/:wid/runs?limit=20` with a valid opaque session cookie.

| Target RPS | Achieved RPS | Requests | p50 (ms) | p90 (ms) |   p95 (ms) | p99 (ms) | Max (ms) | Dropped | Check Pass |
| ---------: | -----------: | -------: | -------: | -------: | ---------: | -------: | -------: | ------: | ---------: |
|         10 |        10.00 |      150 |    14.46 |    25.73 |      37.62 |        — |   118.48 |       0 |       100% |
|         25 |        25.05 |      376 |    12.29 |    16.01 |      18.95 |        — |    62.87 |       0 |       100% |
|         50 |        50.03 |      751 |    11.31 |    13.35 |      14.30 |        — |    34.21 |       0 |       100% |
|        100 |       100.01 |    1,501 |    11.35 |    28.32 | **203.23** |        — |   573.70 |       0 |       100% |

Note: k6 v1 default `--summary-export` omits `p(99)` unless explicitly configured in `summaryTrendStats`. At `100 req/s`, median latency remained `11.35 ms` with zero dropped iterations; tail `p95` jumped from `14.30 ms` to `203.23 ms` (`max 573.70 ms`), consistent with queueing in the single API process's default `pg.Pool` (`max: 10`).

## Scenario 2 — Workflow Ingestion Latency (Measured Separately from Read Load)

Phase 1 directional target: ingestion `p95 < 200 ms`.

| Sub-Scenario                                       | Target RPS | Requests | Achieved RPS | p50 (ms) |  p95 (ms) | Max (ms) | Accepted | HTTP 409 | HTTP 429 | Dropped |
| -------------------------------------------------- | ---------: | -------: | -----------: | -------: | --------: | -------: | -------: | -------: | -------: | ------: |
| Manual Trigger                                     |         10 |      101 |        10.05 |    47.72 | **80.73** |   376.67 |      101 |        0 |        0 |       0 |
| Conflicting Idempotency (same key, varied payload) |         10 |       50 |        10.00 |    14.44 | **22.67** |    58.44 |        2 |       48 |        0 |       0 |
| Signed GitHub Webhook                              |          5 |       75 |         5.00 |    43.30 | **66.47** |   114.29 |       75 |        0 |        0 |       0 |

### Dual Idempotency Verification (`benchmarks/verify-idempotency.mjs`, Phase 10.1)

| Case                                                         | Requests | HTTP Statuses | `idempotentReplay: true` | Unique Run IDs | PostgreSQL Row Count | Result   |
| ------------------------------------------------------------ | -------: | ------------- | -----------------------: | -------------: | -------------------: | -------- |
| Identical payload + identical `Idempotency-Key` (concurrent) |       10 | `10 × 202`    |        `9` (`1` created) |            `1` |                  `1` | **PASS** |
| Different payload + identical `Idempotency-Key`              |        1 | `1 × 409`     |                        — |              — |                  `1` | **PASS** |

Note: `signedWebhook5rps` ran 75 requests over 15 seconds (default `WEBHOOK_RATE_LIMIT_MAX_PER_MIN=60`; the 15 s run crossed a UTC minute window boundary).

## Scenario 3 — Concurrent Lightweight DAG Submissions (Single Workspace)

Deterministic 3-node DAG (`manualTrigger -> transform -> output`) submitted concurrently by k6 `per-vu-iterations`. All execution timings queried directly from PostgreSQL `workflow_runs` and `node_runs`.

| Concurrent Submissions | Outstanding / Succeeded | Peak Sampled `RUNNING` Workflows | Lost / Failed | Dup Node Runs | Retries | Submit p95 (ms) | Queue→Start p95 (ms) | Node Exec p95 (ms) | E2E p50 (ms) | E2E p95 (ms) | E2E p99 (ms) | E2E Max (ms) | Outer Wall (ms) |
| ---------------------: | ----------------------: | -------------------------------: | ------------: | ------------: | ------: | --------------: | -------------------: | -----------------: | -----------: | -----------: | -----------: | -----------: | --------------: |
|                     10 |                 10 / 10 |                               0* |             0 |             0 |       0 |          519.31 |                  480 |                139 |        1,170 |        1,827 |        1,827 |        1,827 |           2,922 |
|                     25 |                 25 / 25 |                               20 |             0 |             0 |       0 |          697.58 |                  669 |                134 |        2,133 |        3,064 |        3,191 |        3,191 |           4,886 |
|                     50 |                 50 / 50 |                               40 |             0 |             0 |       0 |        1,661.74 |                1,728 |                237 |        5,088 |        6,115 |        8,793 |        8,793 |         85,458† |
|                    100 |               100 / 100 |                               77 |             0 |             0 |       0 |        6,858.30 |                8,663 |                284 |       10,725 |       13,656 |       14,750 |       15,923 |          22,176 |

\* `c=10` completed before the first `300 ms` drain poll tick; `peakRunningNodes` was not sampled separately in Phase 10 (measured explicitly in the Phase 10.1 multi-workspace benchmark below).
† **Honest anomaly note (`c=50`):** PostgreSQL timestamps confirm every run completed in `<= 8,793 ms` (`p95 = 6,115 ms`), with `0` retries and `0` duplicates. The `85,458 ms` outer wall time came from a transient `docker compose exec psql` polling stall in the benchmark harness (`drainMs = 81,842 ms`, `activeDbConns = 4`), not from workflow execution delay.

## Scenario 4 — Representative Agentic & Governed Workflows

Human review wait time is excluded from active engine latency.

| Workflow Type                                         | Samples | Active Engine p50 (ms) | p95 (ms) | All Samples (ms)                 |
| ----------------------------------------------------- | ------: | ---------------------: | -------: | -------------------------------- |
| Mock AI + Read-Only MCP Stdio (`flowforge-ops`)       |       5 |                  1,679 |    2,685 | `[1459, 1558, 1679, 1698, 2685]` |
| Governed Approval — Pre-Pause (`-> WAITING_APPROVAL`) |       3 |                    797 |        — | `[760, 797, 805]`                |
| Governed Approval — Post-Approve (`-> SUCCEEDED`)     |       3 |                    647 |        — | `[554, 647, 772]`                |

Note: `aiAgent` runs used the deterministic **MOCK** provider (`isMock: true`). **LIVE MODEL QUALITY: NOT VERIFIED.**

## Scenario 5A — Worker Horizontal Scale-Out (Single Workspace — Preserved)

Identical 40-run concurrent burst against a **single workspace** (`WORKER_MAX_CONCURRENCY_PER_WORKSPACE=2`, `WORKER_CONCURRENCY=4`).

| Worker Replicas | Succeeded | Throughput (runs/s) | Wall (ms) | Queue→Start p95 (ms) | Node Exec p50 (ms) | E2E p95 (ms) | Peak Worker RAM            |
| --------------: | --------: | ------------------: | --------: | -------------------: | -----------------: | -----------: | -------------------------- |
|               1 |   40 / 40 |            **5.25** |     7,619 |                2,550 |                 99 |        5,009 | `117.5 MiB / 384 MiB`      |
|               2 |   40 / 40 |            **3.93** |    10,188 |                3,728 |                245 |        6,739 | `118.0 MiB / 384 MiB` each |

**Finding:** On a single workspace, adding a second worker _slowed_ throughput (`0.75x`) because both replicas contend for the exact same cluster-wide PostgreSQL cap of `2` active workspace slots.

## Scenario 5B — Worker Horizontal Scale-Out (Multi-Workspace, Phase 10.1)

4 isolated fixture workspaces (`W = 4`), 40 five-node DAG runs per trial interleaved round-robin (10 per workspace). Both `WORKER_MAX_CONCURRENCY_PER_WORKSPACE=2` and `WORKER_CONCURRENCY=4` remained unchanged. Two repeated trials per replica count.

Throughput and latencies below use **PostgreSQL-authoritative timestamps** (`max(completed_at) - min(created_at)` span across all 40 runs in the trial; the outer Node harness polling loop hit ~92–93 s due to concurrent `150 ms` `docker compose exec psql` sampling overhead and is excluded from execution throughput).

| Trial         | Worker Replicas | Completed / Submitted | Peak In-Flight / `RUNNING` Wf | Peak `RUNNING` Nodes | Peak `PENDING` Outbox | DB Span (ms) | DB Throughput (runs/s) |  E2E p50 (ms) |  E2E p95 (ms) |  E2E p99 (ms) | Failed / Retries / Dup |
| ------------- | --------------: | --------------------: | ----------------------------: | -------------------: | --------------------: | -----------: | ---------------------: | ------------: | ------------: | ------------: | ---------------------- |
| Trial 1       |               1 |               40 / 40 |                       40 / 40 |                  `4` |                     9 |      8,282.0 |                 `4.83` |       7,081.0 |       7,168.6 |       7,271.5 | `0 / 0 / 0`            |
| Trial 2       |               1 |               40 / 40 |                       40 / 40 |                  `3` |                     8 |      6,725.0 |                 `5.95` |       5,530.0 |       5,689.0 |       5,723.5 | `0 / 0 / 0`            |
| **Avg (w=1)** |           **1** |           **40 / 40** |                   **40 / 40** |            **`3.5`** |               **8.5** |  **7,503.5** |             **`5.39`** | **`6,305.5`** | **`6,428.8`** | **`6,497.5`** | **`0 / 0 / 0`**        |
| Trial 1       |               2 |               40 / 40 |                       40 / 40 |                  `5` |                    12 |      5,910.0 |                 `6.77` |       3,896.5 |       4,654.9 |       4,937.1 | `0 / 0 / 0`            |
| Trial 2       |               2 |               40 / 40 |                       40 / 39 |                  `5` |                    11 |      7,090.0 |                 `5.64` |       4,683.0 |       6,030.9 |       6,817.0 | `0 / 0 / 0`            |
| **Avg (w=2)** |           **2** |           **40 / 40** |                 **40 / 39.5** |            **`5.0`** |              **11.5** |  **6,500.0** |             **`6.21`** | **`4,289.8`** | **`5,342.9`** | **`5,877.1`** | **`0 / 0 / 0`**        |

**Measured Multi-Workspace Comparison (w=2 vs w=1):**

- **Average DB-span throughput:** `5.39 → 6.21 runs/s` (**`1.15x` speedup**, with Trial 1 achieving **`1.40x`** and Trial 2 showing `-5.2%` single-host VM variance).
- **Average E2E p50:** `6,305.5 → 4,289.8 ms` (**`32.0%` faster**).
- **Average E2E p95:** `6,428.8 → 5,342.9 ms` (**`16.9%` faster**).
- **Peak simultaneous executing nodes:** rose from **`3–4`** (capped by 1 worker's 4 slots) to **`5`** across independent workspaces while strictly enforcing `2` per workspace.
- **Why not `2.0x`?** Both replicas share one local Docker Desktop VM, one PostgreSQL instance, one scheduler outbox dispatcher, and lightweight sub-100 ms nodes whose execution time is dominated by DB transaction round-trips rather than CPU work.

Sample container resource snapshot during multi-workspace execution (`w=2`, Trial 1): `web 135.2 MiB`, `api 171.0 MiB`, `scheduler 103.8 MiB`, `worker-1 125.1 MiB`, `worker-2 128.0 MiB`, `postgres 53.72 MiB`, `valkey 9.89 MiB` (**total `~726.7 MiB / 3.49 GiB`**).

## Scenario 6 — Sustained Baseline + Burst & Resource Footprint

Profile: 2 req/s baseline (20 s) → 15 req/s burst (6 s) → 2 req/s recovery (14 s).

- **Submitted / Succeeded:** `210 / 210` (`0` failed, `0` retries, `0` duplicates, `0` dropped iterations)
- **HTTP Acceptance:** `p50 = 47.87 ms`, `p95 = 65.61 ms`, `max = 159.03 ms` (`100%` pass)
- **E2E Execution:** `p50 = 1,801 ms`, `p95 = 5,042 ms`, `max = 6,703 ms`
- **Drain Time After Last Submit:** `557 ms`
- **Valkey Memory:** `1.94 MB` (before) → `4.17 MB` used / `4.19 MB` peak (after 664+ total runs)
- **Container Memory Snapshot (7 active containers, 2 workers):** `~665 MiB` total (`~18.6%` of Docker Desktop's `3.49 GiB` VM limit)

## Bottleneck Analysis — PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)`

| Hot Query                                                         | Plan Node / Index Used                                              | Execution Time | Shared Hits |
| ----------------------------------------------------------------- | ------------------------------------------------------------------- | -------------: | ----------: |
| Outbox claim (`PENDING`, `available_at <= NOW()`, `LIMIT 50`)     | `Index Scan using idx_outbox_status_available`                      |     `0.401 ms` |           8 |
| Per-workspace active node concurrency count                       | `Index Only Scan using idx_node_runs_ws_status` (`Heap Fetches: 0`) |     `0.328 ms` |           3 |
| Workflow runs list (`ORDER BY created_at DESC, id DESC LIMIT 20`) | `Index Scan using idx_workflow_runs_ws_created_id`                  |     `0.322 ms` |          12 |
| SSE execution events catch-up (`seq > 0 LIMIT 50`)                | `Index Scan using idx_execution_events_ws_run_seq`                  |     `0.791 ms` |          41 |

No missing database index was found. Tail latency at `100 req/s` reads is dominated by single-process API + default `pg.Pool` (`max: 10`) queueing.

## Container-Level Failure & Recovery Experiments (A–D)

Target: controlled recovery `< 60 s` (`benchmarks/recovery-experiments.mjs` on `flowforge-isolated`).

| Experiment                                                                     | Result   | Recovery Time | Key Durable Assertions                                                         |
| ------------------------------------------------------------------------------ | -------- | ------------: | ------------------------------------------------------------------------------ |
| **A — Worker Lease Recovery** (expired lease owned by stopped/replaced worker) | **PASS** |  **`4.61 s`** | `fenceTokenAfterRecovery = 2`, `attemptCount = 2`, completed `SUCCEEDED`       |
| **B — Scheduler Stop & Restart** (5 runs queued while scheduler stopped)       | **PASS** |  **`9.04 s`** | `pendingOutboxWhileStopped = 5`, all `5/5` reconciled to `SUCCEEDED`           |
| **C — Disposable Valkey Outage & `FLUSHALL`**                                  | **PASS** |  **`2.66 s`** | See exact sequence below                                                       |
| **D — Approval Pause Across Worker & Scheduler Restarts**                      | **PASS** |  **`4.37 s`** | `approvalPersisted = true`, `confirmedEffects = 1` after exact-action approval |

### Exact Valkey Recovery Sequence (Experiment C)

1. Stopped disposable isolated `valkey` container (`flowforge-isolated-valkey-1`).
2. Polled `GET /api/v1/health/ready` → API accurately reported **`503 Service Unavailable`**.
3. Submitted a new manual workflow run (`POST /api/v1/workspaces/:wid/workflows/:id/runs`) while Valkey was down → API **durably accepted `202 Accepted`** in PostgreSQL (`workflow_runs`, `node_runs`, `edge_runs`, `outbox` `PENDING`) independently of queue availability.
4. Started disposable `valkey`, waited for `PING → PONG`, and executed **`FLUSHALL`** (strictly on isolated Valkey) to simulate complete loss of in-memory queue state.
5. Scheduler `OutboxDispatcher` / `RecoveryReconciler` automatically reconciled the pending work from PostgreSQL without duplicate or unauthorized side effects; run reached **`SUCCEEDED`** in **`2.66 s`**, and `GET /api/v1/health/ready` returned **`200 OK`**.

## Limitations

- Single-host loopback benchmarking eliminates network RTT and shares CPU/RAM across all containers and load generators.
- Outer harness `docker compose exec psql` sampling adds process-spawn overhead; DB-authoritative timestamps (`max(completed_at) - min(created_at)`) provide true execution spans.
- Mock AI + MCP measurements validate engine orchestration and stdio IPC overhead, not live hosted LLM latency or quality.
