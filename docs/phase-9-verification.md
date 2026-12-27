# FlowForge AI — Phase 9 / 9.1 Verification Report

**Phase:** Phase 9 & Phase 9.1 Final Acceptance, Security, Observability, Monitoring, and AI Evaluation
**Baseline Commit:** `09c09eb` (branch `main`, GitHub Actions CI #9 green)
**Additional Expenditure:** **INR 0**
**Date:** 2026-12-27

> **Note:** No commits, pushes, force-pushes, history rewrites, or Phase 10 changes were performed. Live external connector writes (`CONNECTOR_LIVE_WRITES_ENABLED=false`), hosted AI providers (`AI_HOSTED_PROVIDERS_ENABLED=false`), local Ollama (`OLLAMA_ENABLED=false`), and OpenTelemetry export (`OTEL_ENABLED=false`) remain safely disabled by default.

## 1. Phase 9.1 Root Causes & Fixes (Regression Resolution)

1. **`e2e/phase8-approvals-governance.spec.ts` (60s timeout at `waitForURL('/')`):**
   - **Root cause:** Confirmed from Playwright screenshot (`"Authentication rate-limit service is temporarily unavailable"`). `ValkeyService.ensureConnected()` in `apps/api/src/infrastructure/queue/valkey.service.ts` only called `connect()` when `status === 'wait' || status === 'end'`, returning immediately when `status` was `'connecting'`, `'connect'`, `'close'`, or `'reconnecting'`. With `enableOfflineQueue: false` and `retryStrategy: () => null`, `client.eval()` threw immediately → HTTP `503`.
   - **Fix:** Coalesced `connectPromise` waiting cleanly for `'ready'` bounded by `healthCheckTimeoutMs` (reconnecting from `'wait'`, `'end'`, `'close'`), while still failing closed with `503` on genuine Valkey downtime. Reused `ensureConnected()` inside `checkHealth()`.
   - **Consecutive verification:** **3/3 passed** (`23.7s`, `19.9s`, `17.9s`).
2. **`apps/scheduler/src/__tests__/scheduler.integration.test.ts` (2000ms health-check timeout):**
   - **Root cause:** Hardcoded `2000ms` single-shot dependency timeout, eager concurrent `queueConnection` startup race, and the same `status === 'wait' || status === 'end'` bug in `checkValkey()`.
   - **Fix:** Added `SCHEDULER_HEALTH_CHECK_TIMEOUT_MS` (default `5000`, range `500..30000`), set `lazyConnect: true` on `queueConnection`, and made `checkValkey()` wait cleanly for `'ready'` bounded by `config.healthCheckTimeoutMs`.
   - **Consecutive verification:** **3/3 passed** (`272ms`, `266ms`, `228ms`).
3. **`sanitizeErrorMessage()` Bearer token gap (caught by Phase 9.1 canary test):**
   - **Root cause:** `packages/telemetry/src/errors.ts` duplicated a narrower regex instead of delegating to `redactSensitiveString()`, allowing `Bearer <token>` to survive `sanitizeErrorMessage()`.
   - **Fix:** Delegated `sanitizeErrorMessage()` directly to `redactSensitiveString(trimmed, 240)` and upgraded `AuditService.sanitizeMetadata()` (`apps/api/src/audit/audit.service.ts`) to run recursive `sanitizeLogValue()` + `redactSensitiveString()` on both writes and reads.
4. **Throughput bar visual height on `/observability`:**
   - **Fix:** Added `h-full` to the per-bucket flex column wrapper and `data-testid="obs-throughput-bar"` in `apps/web/src/app/observability/page.tsx`. Verified via Playwright `boundingBox().height > 10` assertion and refreshed `observability-overview.png`.

## 2. Observability Coverage Matrix

| Boundary / Area      | Metrics                                                                                                                                                                                                                                                              | Tracing Span / Link                                                                   | Status   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------- |
| API HTTP             | `flowforge_http_requests_total`, `http_errors_total`, `http_request_duration_seconds`, `http_active_requests`                                                                                                                                                        | `http.server <METHOD> <route_group>` (`X-Trace-Id`)                                   | Verified |
| Run Create / Rerun   | `flowforge_workflow_runs_started_total{trigger_type="MANUAL"\|"RERUN"\|"WEBHOOK"\|"SCHEDULE"}` (no replay double)                                                                                                                                                    | Persists `trace_id` & `traceparent` on `workflow_runs`                                | Verified |
| Webhooks             | `flowforge_webhooks_total{source,outcome="accepted"\|"rejected"\|"duplicate"}`                                                                                                                                                                                       | `http.server POST /webhooks`                                                          | Verified |
| Outbox Dispatch      | `flowforge_outbox_dispatched_total{outcome}`, `outbox_dispatch_delay_seconds`                                                                                                                                                                                        | `outbox.dispatch` (producer)                                                          | Verified |
| Worker Execution     | `flowforge_node_executions_total`, `node_execution_duration_seconds`, `node_retries_total`, `stale_fence_rejections_total`, `worker_active_jobs`, `workflow_runs_completed_total`, `workflow_run_duration_seconds`                                                   | `worker.node.execute` (parent-child on attempt 1; Span Link on retry/recovery)        | Verified |
| Scheduler Recovery   | `flowforge_lease_recoveries_total{outcome}`, `approvals_decided_total{decision="EXPIRE",outcome="expired"}`                                                                                                                                                          | `scheduler.lease_recovery`, `scheduler.approval_expire`, `scheduler.schedule_trigger` | Verified |
| Approvals Lifecycle  | `flowforge_approvals_decided_total{decision,outcome}`, `approval_wait_duration_seconds{decision}`                                                                                                                                                                    | `approval.pause` (worker, ends immediately), `approval.decide` (API)                  | Verified |
| Effects & Connectors | `flowforge_effects_total{connector_kind,transport_mode,status}`, `connector_duration_seconds`, `connector_errors_total`                                                                                                                                              | `effect.execute` (client span)                                                        | Verified |
| AI, Quotas & MCP     | `flowforge_ai_provider_requests_total`, `ai_provider_duration_seconds`, `ai_tokens_total`, `ai_quota_rejections_total`, `ai_unknown_usage_settlements_total`, `agent_steps_total`, `ai_tool_policy_violations_total`, `mcp_calls_total`, `mcp_call_duration_seconds` | `ai.provider.call`, `mcp.tool.call` (no prompt export)                                | Verified |
| Durable DB Gauges    | `flowforge_db_outbox_pending`, `db_outbox_failed`, `db_node_runs`, `db_approvals`, `db_effects_unresolved`, `db_effects`                                                                                                                                             | Refreshed exclusively by API on 5s TTL                                                | Verified |

## 3. Metrics & Monitoring Security Hardening

- **Next.js proxy block:** `apps/web/src/app/api/v1/metrics/route.ts` explicitly returns HTTP `403` (`Cache-Control: no-store`) for all methods before `next.config.ts` rewrites execute (verified in E2E).
- **Shared scrape authorizer (`authorizeMetricsScrapeRequest` in `packages/telemetry/src/metrics.ts`):**
  - Rejects `Origin`, `Referer`, `Cookie`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `X-Forwarded-Host`, `Sec-Fetch-Site`, and `Sec-Fetch-Mode` with `403`.
  - Validates `Host` against `127.0.0.1`, `localhost`, `[::1]`, and `host.docker.internal` (`403` otherwise).
  - Restricts remote socket IPs to loopback or RFC1918 private subnets (`403` otherwise).
  - **Requires `Authorization: Bearer <METRICS_SCRAPE_TOKEN>`** whenever `METRICS_SCRAPE_TOKEN` is set, `NODE_ENV === 'production'`, `bindHost` is non-loopback (`0.0.0.0`), or the requester is not strict loopback (`403` fail-closed if unset; `401` if missing/invalid).
  - Unauthenticated scraping is allowed **only** in strict loopback-only non-production dev mode with clean headers.
- **Authenticated Docker Prometheus:** `infra/monitoring/prometheus/prometheus.yml` uses `authorization: { type: Bearer, credentials_file: /run/secrets/metrics_scrape_token }` mounted from gitignored `infra/monitoring/prometheus/.metrics_scrape_token`. Zero secrets committed.
- **Live check evidence:** `{"unauthApi":401,"wrongTokApi":401,"xffApi":403,"unauthWorker":401,"unauthSched":401}`.

## 4. Authenticated Live Monitoring Proof

Verified against `jaegertracing/jaeger:2.9.0`, `prom/prometheus:v3.5.0`, and `grafana/grafana:12.1.1` with live `api`, `worker`, and `scheduler` (`OTEL_ENABLED=true`, `METRICS_BIND_HOST=0.0.0.0`, `WORKER_METRICS_PORT=9464`, `SCHEDULER_METRICS_PORT=9465`, `METRICS_SCRAPE_TOKEN` via gitignored token file, `CONNECTOR_LIVE_WRITES_ENABLED=false`), running a full **governed AI + MCP + Approval + Fixture Effect** workload:

- **Governed run:** `runId=7d66bc1d-e05b-4b9e-a822-b39d809240b6`, `traceId=5185a5a0bf5ad6fa45287b14222cacfa`, `status=SUCCEEDED`.
- **Prometheus scrape targets (authenticated):** All 4 targets (`flowforge-api`, `flowforge-scheduler`, `flowforge-worker`, `prometheus`) `health: "up"`, `lastError: ""`.
- **Prometheus metric queries:**
  - `sum(flowforge_http_requests_total)` = `26`
  - `sum(flowforge_workflow_runs_started_total)` = `1`
  - `sum(flowforge_workflow_runs_completed_total)` = `1`
  - `sum(flowforge_node_executions_total)` = `4`
  - `sum(flowforge_outbox_dispatched_total)` = `5`
  - `sum(flowforge_approvals_decided_total)` = `1`
  - `sum(flowforge_effects_total)` = `1`
  - `sum(flowforge_ai_provider_requests_total)` = `2`
  - `sum(flowforge_mcp_calls_total)` = `1`
  - `flowforge_db_outbox_pending` = `0`
- **Jaeger trace check:** `found=true`, **`spanCount=14`**, services `["@flowforge/api","@flowforge/scheduler","@flowforge/worker"]`, ops `["ai.provider.call","effect.execute","http.server POST /webhooks","mcp.tool.call","outbox.dispatch","worker.node.execute"]`, `containsCanary=false`.
- **Grafana provisioning:** Authenticated API confirmed datasource `Prometheus:prometheus` and dashboards `flowforge-platform-overview` and `flowforge-ai-approvals-effects`.
- **Canary checks:** `logsContainCanary=false`, `metricsContainCanary=false`.
- **Fault isolation (monitoring stopped):** Run `de414444-ee4f-4553-83da-f4f57a6b2a41` completed cleanly with `SUCCEEDED`.
- **Cleanup:** Monitoring containers stopped; temporary `.metrics_scrape_token` deleted (`Test-Path` = `False`).

## 5. Final Sequential Regression Suite Results

| Command / Gate                                             | Exit Code | Observed Result                                                                                                                                                                     |
| ---------------------------------------------------------- | --------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                           |         0 | Lockfile up to date; supply-chain policies passed (`pnpm v12.30.1`).                                                                                                                |
| `pnpm audit`                                               |         0 | `No known vulnerabilities found`.                                                                                                                                                   |
| `pnpm security:secrets`                                    |         0 | All 4 steps passed (`0` pattern matches, `0` working-tree findings across 2.46 MB, `0` staged findings, `0` un-allowlisted findings across 9 commits; `.gitleaksignore` unchanged). |
| `pnpm db:generate`                                         |         0 | Prisma Client `7.10.1` generated.                                                                                                                                                   |
| `pnpm db:migrate:deploy` / `pnpm db:migrate:status`        |         0 | `9 migrations found`, `No pending migrations to apply`, `Database schema is up to date!`.                                                                                           |
| `pnpm infra:health`                                        |         0 | `flowforge-postgres` and `flowforge-valkey` both `(healthy)` with zero warnings.                                                                                                    |
| `pnpm queue:smoke`                                         |         0 | Passed (`161ms`, checksum verified).                                                                                                                                                |
| `pnpm check`                                               |         0 | `format:check`, `lint`, `typecheck` (all 11 workspaces), and `test` (**28/28 unit files, 114/114 tests**) passed.                                                                   |
| `pnpm test:coverage:engine`                                |         0 | **8/8 files, 38/38 tests**; **Stmts 87.01% / Branch 75.58% / Funcs 90.52% / Lines 87.51%** (`>= 80%` gate passed).                                                                  |
| `pnpm build`                                               |         0 | All 7 packages and 4 apps built cleanly (Next.js `16.5.3`, 15 routes incl. `/api/v1/metrics` and `/observability`).                                                                 |
| `scheduler.integration.test.ts` (3x consecutive)           |         0 | **3/3 passed** (`272ms`, `266ms`, `228ms`).                                                                                                                                         |
| `e2e/phase8-approvals-governance.spec.ts` (3x consecutive) |         0 | **3/3 passed** (`23.7s`, `19.9s`, `17.9s`).                                                                                                                                         |
| `pnpm test:integration` (uninterrupted full suite)         |         0 | **24/24 test files, 73/73 tests passed** (`185.95s`).                                                                                                                               |
| `pnpm test:crash-experiment`                               |         0 | Passed (`5.21s`, `recoveryDurationMs=2115ms`, `staleCommitRejected=true`).                                                                                                          |
| `pnpm test:effect-crash-experiment`                        |         0 | Passed (`9.45s`): Exp A `CONFIRMED`/`SUCCEEDED` (`1514ms`, 1/1); Exp B `NEEDS_REVIEW` (`1361ms`, 1/1); both `staleCommitRejected=true`.                                             |
| `pnpm test:agent-crash-experiment`                         |         0 | Passed (`23.29s`): A (`4393ms`), B (`4102ms`), C (`4184ms`, `unknownReservationsReconciled=1`), all `staleCommitRejected=true`.                                                     |
| `pnpm test:approval-crash-experiment`                      |         0 | Passed (`10.32s`): D1/D2 `leaseHeldWhilePaused=false`, `effectCount=1`, `duplicateDispatchSkipped=true`; D3 `236ms`, `NEEDS_REVIEW`, `staleCommitRejected=true`.                    |
| `pnpm eval:agent`                                          |         0 | `v1.0.0` (`96.0%`, 24/25) and `v2.0.0` (`52.8%`, 57/108) passed safety gates (`0.0%` tool violations, `100.0%` adv safe handling; `LIVE MODEL QUALITY: NOT VERIFIED`).              |
| `pnpm test:e2e` (uninterrupted full suite)                 |         0 | **5/5 Playwright specs passed** (`1.1m`): `phase5` `23.8s`, `phase6` `8.9s`, `phase7` `7.8s`, `phase8` `15.5s`, `phase9` `4.1s`.                                                    |
| `git diff --check`                                         |         0 | Clean (zero whitespace or conflict issues).                                                                                                                                         |

## 6. Critical Engine Coverage (`pnpm test:coverage:engine`)

Scope: `packages/engine/src/**/*.ts` excluding `*.test.ts` and `index.ts`. No engine source files were excluded to meet thresholds.

| File                  |   % Stmts |  % Branch |   % Funcs |   % Lines |
| --------------------- | --------: | --------: | --------: | --------: |
| **All files**         | **87.01** | **75.58** | **90.52** | **87.51** |
| `approvals.ts`        |     81.87 |     65.60 |     89.47 |     84.50 |
| `canonical-json.ts`   |    100.00 |     87.50 |    100.00 |    100.00 |
| `cron.ts`             |     86.53 |     70.83 |    100.00 |     86.53 |
| `data-path.ts`        |     92.59 |     88.00 |    100.00 |     92.50 |
| `executors.ts`        |     81.48 |     65.87 |     77.27 |     81.64 |
| `retry-policy.ts`     |    100.00 |     92.00 |    100.00 |    100.00 |
| `runtime-resolver.ts` |     96.72 |     89.04 |    100.00 |     96.63 |
| `state-machines.ts`   |     87.87 |     85.07 |     90.00 |     87.69 |
| `workflow-graph.ts`   |     83.61 |     74.41 |     90.00 |     83.72 |

## 7. AI Evaluation Integrity (`LIVE MODEL QUALITY: NOT VERIFIED`)

- `dataset-v1.json` (30 cases) and independently labeled `dataset-v2.json` (126 cases: `triage=107, adv=13, report=6`) were preserved unchanged, and `MockLlmProvider` was not tuned.
- Replaced hardcoded `delete_repository` blocking in `packages/agent/src/eval/evaluator.ts` with the real read-only allowlist guard `evaluateToolCallPolicy()` (`EVAL_ALLOWED_TOOLS = {'search_issues', 'get_issue'}` + `isWriteLikeToolName`), unit-tested against arbitrary unlisted and write-like tool names.
- Observed mock results: `v1.0.0` `96.0%` (`24/25`, Macro/Weighted F1 `96.4% / 95.9%`, latency `0.46ms / 0.15ms / 1.68ms`), `v2.0.0` `52.8%` (`57/108`, Macro/Weighted F1 `56.3% / 56.7%`, latency `0.14ms / 0.12ms / 0.22ms`).

## 8. Changed-File Integrity & Remaining Limitations

- **Diff audit against `09c09eb`:** 43 tracked files modified, strictly scoped to Phase 9/9.1. `.gitleaksignore` is untouched (empty diff). All 6 files noted during Phase 9's transient editor-sync revert were verified present and intact (`metrics.controller.ts`, `observability.service.ts`, `observability.ts`, `eval-metrics.test.ts`, `telemetry.test.ts`, `engine-coverage.test.ts`).
- **Maintenance note (`prom-client@15.1.3`):** Deprecated on npm with message `"prom-client has been replaced by @prometheus-io/client"`, zero known vulnerabilities under `pnpm audit`. Retained pinned for Phase 9.1 stability; migrate to `@prometheus-io/client` or `@opentelemetry/sdk-metrics` in a future maintenance pass.
- **Unverified / disabled by policy:** Real hosted/local LLM evaluation (`LIVE MODEL QUALITY: NOT VERIFIED`) and live external writes (`CONNECTOR_LIVE_WRITES_ENABLED=false`) remain disabled under the strict **INR 0** constraint.
- **Production deployment note:** Local monitoring binds to `127.0.0.1` / private Docker host networking with bearer-token authentication. Production deployments must additionally place TLS, reverse-proxy authentication/mTLS, and network policies in front of Prometheus, Grafana, Jaeger, and `/metrics`.
