# FlowForge AI — Demonstration Guide (Demos A, B & C)

All demonstrations run strictly locally at **INR 0** using deterministic fixtures inside the isolated Docker Compose stack (`flowforge-isolated`), leaving developer databases and volumes untouched.

> **Safety Defaults:** `CONNECTOR_LIVE_WRITES_ENABLED=false`, `AI_HOSTED_PROVIDERS_ENABLED=false`, `OLLAMA_ENABLED=false`, `OTEL_ENABLED=false`.
> **AI Disclosure:** All AI demonstrations use the explicitly labeled **MOCK** provider (`flowforge-mock-triage-v1` / `flowforge-mock-report-v1`). **LIVE MODEL QUALITY: NOT VERIFIED.**

---

## 1. Prerequisites & Setup Commands

### Windows PowerShell

```powershell
pnpm install --frozen-lockfile
pnpm docker:isolated:env
# Build once (if images are not already built)
foreach ($t in @('migrate','api','worker','scheduler','web')) {
  docker build --target $t -t "flowforge-ai-$($t):phase10" -f infra/docker/Dockerfile .
}
pnpm docker:isolated:up
```

### Linux / macOS (Bash)

```bash
pnpm install --frozen-lockfile
pnpm docker:isolated:env
for t in migrate api worker scheduler web; do
  docker build --target "$t" -t "flowforge-ai-$t:phase10" -f infra/docker/Dockerfile .
done
pnpm docker:isolated:up
```

Verify readiness:

- Web UI: `http://127.0.0.1:13000`
- API Liveness: `http://127.0.0.1:14000/api/v1/health/live`
- API Readiness: `http://127.0.0.1:14000/api/v1/health/ready`

## 2. Automated Reproduction of Demos A & B (+ 11 Screenshots)

```bash
node scripts/capture-phase11-demo.mjs
```

The script registers a synthetic account (`demo-owner-*@flowforge-demo.local`), creates **fixture-only** credentials (`isFixture: true`, zero real tokens), publishes and executes **Demo A** and **Demo B**, and writes 11 screenshots to `docs/assets/screenshots/`.

### DEMO A — AI-GitHub Issue Triage (Governed Write)

- **Flow:** Signed fixture GitHub webhook (`issues.opened`) → `aiAgent` (mock provider, read-only MCP stdio tools `search_issues` / `get_issue`) → `humanApproval` (pauses durably at `WAITING_APPROVAL` with canonical SHA-256 `proposalDigest`) → `githubAction` (`addComment` in fixture mode) → `output`.
- **What to Verify:**
  - Webhook authenticated via raw-body HMAC-SHA256 (`X-Hub-Signature-256`) returns `202`.
  - AI output explicitly labeled `isMock: true`; MCP calls recorded in `agent_steps`.
  - `/approvals` displays the exact destination, credential version, transport mode (`fixture`), and proposed comment payload.
  - Decision submits matching `expectedProposalDigest`; only then does the worker execute the fixture write and persist a `CONFIRMED` `Effect` plus immutable `AuditEvent` entries.

### DEMO B — Engineering Status Report (Scheduled Parallel DAG)

- **Flow:** `scheduleTrigger` (5-field UTC cron `0 9 * * *`) → **3 parallel branches** (`listIssues`, `listPullRequests`, `getChecks` in fixture mode) → `join` (`waitForAllActive`) → `aiAgent` (mock `engineering_report` schema with read-only MCP tools) → `output`.
- **What to Verify:**
  - UTC schedule trigger persisted and bound to immutable published `workflowVersionId`.
  - All 3 parallel `githubRead` branches execute independently and converge at `join`.
  - Final `SUCCEEDED` run output contains the synthesized structured engineering report.

### DEMO C — Distributed Failure & Recovery

Run all 4 container-level fault experiments against `flowforge-isolated`:

```bash
pnpm bench:recovery
```

- **Experiment A (Worker Lease Recovery):** Worker stopped with expired `RUNNING` lease → replacement worker reclaims with incremented `fence_token`, records `LEASE_LOST` attempt, and completes `SUCCEEDED` (`~4.6 s`).
- **Experiment B (Scheduler Stop/Restart):** 5 runs queued while scheduler stopped → pending outbox rows durably accumulate in PostgreSQL → scheduler restarts and reconciles all `5/5` (`~9.0 s`).
- **Experiment C (Valkey Outage & `FLUSHALL`):** Disposable isolated Valkey stopped → `/api/v1/health/ready` returns **`503`** → new run durably accepted **`202`** in PostgreSQL → Valkey restored + `FLUSHALL` → scheduler reconciles pending work from PostgreSQL (`~2.7 s`).
- **Experiment D (Approval Pause Across Restarts):** Run pauses at `WAITING_APPROVAL` → `worker` & `scheduler` restarted → approval remains `PENDING` → authorized `APPROVE` resumes and produces `1` confirmed fixture effect (`~4.4 s`).

> **Honest Guarantee:** Fencing tokens prevent stale DB commits; universal **exactly-once** external side effects are **not** claimed.

---

## 3. Presenter Walkthrough Scripts

### 60-Second Project Walkthrough

1. Open `http://127.0.0.1:13000/workflows` → open **Demo B** on the React Flow canvas (`03-workflow-studio.png`) to show parallel fan-out/join, typed nodes, and validation.
2. Open **Demo A**'s completed execution (`/executions/:id`, `05-execution-graph-inspector.png`) to highlight node status, timeline, and agent/MCP steps.
3. Open `/approvals` (`09-approvals-queue.png`) and `/observability` (`11-observability.png`) to emphasize exact-action human governance, mock-vs-live AI transparency, and zero-cost reliability engineering.

### 5-Minute Technical Demonstration

1. **Architecture (1 min):** PostgreSQL as sole authoritative state, Valkey/BullMQ transport, separate API/Worker/Scheduler processes, immutable `WorkflowVersion` snapshots.
2. **Visual Studio & DAG Validation (1 min):** Show Demo B parallel graph, click **Validate** (Kahn `O(V+E)`), show immutable published versions (`04-validation-and-versions.png`).
3. **Governed AI Execution (1.5 min):** Walk through Demo A — raw-body HMAC webhook → mock AI + real MCP stdio server → exact-action SHA-256 `proposalDigest` approval → confirmed fixture `Effect` + `/audit` trail.
4. **Reliability & Recovery (1 min):** Run `pnpm bench:recovery` (or show Experiment C: `503 → 202 durable → FLUSHALL → 200 & reconciled`).
5. **Security & AI Eval Honesty (0.5 min):** Show `/credentials` (safe metadata only), `/usage` (atomic quotas), and `/observability` (v1 `96.0%` vs v2 `52.8%` mock accuracy, `LIVE MODEL QUALITY: NOT VERIFIED`).

### 10-Minute Architecture & Reliability Deep Dive

Extend the 5-minute demo with:

1. Code walkthrough of `packages/engine/src/validate-workflow-graph.ts` (`O(V+E)` Kahn) and `runtime-resolver.ts` (edge resolution & skipped-branch BFS).
2. Live child-worker `SIGKILL` experiment (`pnpm test:crash-experiment`) and external-effect reconciliation (`pnpm test:effect-crash-experiment`).
3. Multi-replica Prometheus verification (`--scale worker=2 --profile monitoring` with `dns_sd_configs` + `METRICS_ALLOW_SELF_IP_HOST=true`).
4. Trivy 5-image scan transparency (`0` fixable CVEs; 11 `HIGH` + 1 `CRITICAL` unfixed upstream Debian OS advisories) and `pnpm security:secrets` (Gitleaks v8.30.1 staged-index scan).
5. Single-workspace (`5.25 → 3.93 runs/s`, cap contention) vs 4-workspace (`5.39 → 6.21 runs/s`, `1.15x` avg speedup) scaling trade-offs.

---

## 4. Troubleshooting

- **Port already in use (`13000`/`14000`/`15434`):** Override `ISOLATED_WEB_PORT`, `ISOLATED_API_PORT`, `ISOLATED_POSTGRES_PORT` in `.env.isolated`.
- **Web returns `503 API_UNAVAILABLE`:** Verify `api` container health via `docker compose -p flowforge-isolated -f infra/docker-compose.isolated.yml ps`.
- **Approval decision returns `409`:** Confirm `expectedProposalDigest` matches the exact `proposalDigest` returned by `GET /approvals`.

## 5. Safe Shutdown vs Disposable Cleanup

```bash
# Safe shutdown (preserves isolated volumes for inspection)
docker compose -p flowforge-isolated --env-file .env.isolated -f infra/docker-compose.isolated.yml --profile monitoring stop

# Full disposable cleanup (removes ONLY flowforge-isolated containers, volumes, and network)
pnpm docker:isolated:down
# Remove generated disposable secrets and temp benchmark results
rm -f .env.isolated infra/monitoring/prometheus/.metrics_scrape_token.isolated
rm -rf benchmarks/results
```

**Never** run `docker compose down -v` on the root `docker-compose.yml` if you want to keep your local developer database (`flowforge_postgres_data`).
