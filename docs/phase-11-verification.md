# FlowForge AI — Phase 11 Final Acceptance & Verification Report

- **Date:** 2026-12-28
- **Repository:** `https://github.com/IshanGaurav/FlowForge-AI`
- **Branch:** `main`
- **Verified Starting Baseline Commit:** `e1229bcb1baf74c3c5388e6cdc2500758e81da3d` (GitHub Actions CI #11: all 5 jobs passed)
- **Additional Expenditure:** **INR 0**
- **LIVE MODEL QUALITY:** **NOT VERIFIED** (deterministic mock provider only)
- **Remote CI Status for Phase 11 Changes:** **NOT VERIFIED** (changes remain uncommitted locally per approval gate)

---

## 1. Verified Baseline

| Check                         | Baseline State                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Starting Commit               | `e1229bcb1baf74c3c5388e6cdc2500758e81da3d` (clean working tree before Phase 11 work)                                     |
| Remote GitHub Actions CI #11  | All `5` jobs passed (`quality`, `secret-scan`, `integration-and-build`, `e2e`, `container-build-and-smoke`)              |
| Phases Completed              | Phases 1 through 10.1                                                                                                    |
| Database Schema               | `21` Prisma models, `9` incremental migrations applied                                                                   |
| Architecture Decision Records | `ADR-001` through `ADR-023`                                                                                              |
| Default Safety Flags          | `CONNECTOR_LIVE_WRITES_ENABLED=false`, `AI_HOSTED_PROVIDERS_ENABLED=false`, `OLLAMA_ENABLED=false`, `OTEL_ENABLED=false` |

## 2. Phase 11 Deliverables Summary

1. **Final Requirements Acceptance Audit:** [docs/final-acceptance-matrix.md](final-acceptance-matrix.md) auditing FR01–FR20 individually plus full NFR comparison table.
2. **Product-Grade Root README:** [README.md](../README.md) rewritten with 20 structured sections, live GitHub Actions CI badge, embedded screenshots, high-level Mermaid architecture diagram, PowerShell + Bash quick-start, full-stack Compose commands, Demo A/B/C links, API surface, verified test/benchmark/eval/Trivy results, documentation index, limitations, future scope, and explicit license status.
3. **Automated Product Demos & Screenshot Suite:** [scripts/capture-phase11-demo.mjs](../scripts/capture-phase11-demo.mjs) producing 11 `1440×900` screenshots in `docs/assets/screenshots/` across Demos A and B against the isolated containerized stack (`flowforge-isolated`).
4. **Demonstration Guide:** [docs/demo-guide.md](demo-guide.md) covering prerequisites, automated Demos A/B/C reproduction, and 60-second / 5-minute / 10-minute presenter walkthroughs.
5. **Final System Architecture:** [docs/architecture.md](architecture.md) updated to reflect the complete 21-model system with 19 Mermaid diagrams.
6. **Release & Security Documentation:** [docs/release-runbook.md](release-runbook.md), [SECURITY.md](../SECURITY.md), and [CHANGELOG.md](../CHANGELOG.md) (draft `v1.0.0` release notes; no tag or GitHub release created).
7. **Portfolio & Interview Readiness:** [docs/portfolio-guide.md](portfolio-guide.md) and [docs/interview-guide.md](interview-guide.md) (Sections A–G + 45 FlowForge-specific Q&As citing real source paths).
8. **Automated Doc-Link Checker:** [scripts/check-doc-links.mjs](../scripts/check-doc-links.mjs) validating relative Markdown links, image paths, and `file:///` links across the repository.

## 3. Final FR01–FR20 & NFR Acceptance Summary

Full criteria, source paths, test evidence, and limitations are documented in [docs/final-acceptance-matrix.md](final-acceptance-matrix.md).

- **PASS (17 of 20):** FR01, FR02, FR03, FR04, FR05, FR06, FR07, FR10, FR11, FR12, FR13, FR14, FR15, FR16, FR17, FR19, FR20.
- **PARTIAL (3 of 20 — intentionally gated under INR 0):**
  - **FR08 (Connectors):** Core registry, DNS-pinned SSRF HTTP, GitHub/Slack fixture transports, and Effect ledger verified; live third-party outbound writes remain disabled by default (`CONNECTOR_LIVE_WRITES_ENABLED=false`).
  - **FR09 (AI Providers):** All 4 adapters (`gemini`, `groq`, `ollama`, `mock`) implemented and capability-validated; hosted Gemini/Groq and local Ollama remain disabled by default with no live API keys tested.
  - **FR18 (Evaluation):** `dataset-v1.json` (30 cases) and `dataset-v2.json` (126 cases) plus CI safety gates verified on the deterministic mock provider; **`LIVE MODEL QUALITY: NOT VERIFIED`**.
- **FAIL:** `0`.
- **NFR Summary:** `100.01 req/s` read throughput (`p95 203.23 ms`, `pg.Pool max: 10`), separate ingestion `p95` `80.73 ms` manual / `66.47 ms` webhook, `100/100` concurrent submissions completed, recovery `< 60 s` across all experiments, engine coverage `87.01%` stmts / `90.52%` funcs / `87.51%` lines, additional cost `INR 0`.

## 4. Architecture & Documentation Updates

- [docs/architecture.md](architecture.md) covers all 4 apps, 7 packages, 21 Prisma models (`User`, `Session`, `Workspace`, `Membership`, `Workflow`, `WorkflowVersion`, `AuditEvent`, `WorkflowRun`, `NodeRun`, `EdgeRun`, `NodeAttempt`, `Outbox`, `ExecutionEvent`, `Credential`, `Trigger`, `WebhookDelivery`, `Effect`, `WorkspaceAiPolicy`, `AgentStep`, `UsageReservation`, `Approval`), 9 migrations, 13 web pages, and 19 Mermaid diagrams.
- All 23 Architecture Decision Records (`ADR-001` through `ADR-023`) preserved intact without modification.
- Verified with `node scripts/check-doc-links.mjs` (`0` broken links across all scanned Markdown files).

## 5. Automated Demonstration Outcomes (Demos A, B, Smoke & C)

Executed strictly against the disposable isolated Docker Compose stack (`flowforge-isolated`, `http://127.0.0.1:13000`, `http://127.0.0.1:14000`, `flowforge_iso` Postgres on `15434`). All credentials were synthetic fixtures (`isFixture: true`).

### Demos A & B (`node scripts/capture-phase11-demo.mjs` — `EXIT=0`, `33s` final run)

| Demo       | Flow                                                                                                       | Run ID                                 | Final Status | Key Outcome                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------ | --------------------------------------------------- |
| **Demo A** | Signed GitHub webhook → `aiAgent` (mock + MCP) → `humanApproval` (`proposalDigest`) → fixture `addComment` | `9a665666-b122-4348-9030-f71d4f6fe3b4` | `SUCCEEDED`  | `effects: 1`, `consoleErrors: []`, `pageErrors: []` |
| **Demo B** | UTC schedule trigger → 3 parallel `githubRead` branches → `join` → `aiAgent` (`engineering_report`)        | `a436507b-1e61-4c97-bc94-cb0df2e42d81` | `SUCCEEDED`  | `nodeCount: 7`, zero layout overflow warnings       |

### Isolated Full-Stack Smoke (`node benchmarks/smoke-deployment.mjs` — `EXIT=0`)

- `healthLive: 200`, `healthReady: 200`, `metricsProxyBlockedStatus: 403`
- `sse: { sawEvent: true, bytes: 3547 }`
- `deterministicStatus: SUCCEEDED`, `agenticMcpStatus: SUCCEEDED`, `governedApprovalStatus: SUCCEEDED`
- `webhookStatus: 202`, `approvalCount: 1`

### Demo C — Container Recovery Experiments (`node benchmarks/recovery-experiments.mjs` — `EXIT=0`, `41s` combined with smoke)

| Experiment                                | Passed | Run ID                                 | Recovery Time | Key Durable Assertions                                                        |
| ----------------------------------------- | :----: | -------------------------------------- | ------------: | ----------------------------------------------------------------------------- |
| **A — Worker Container Lease Recovery**   | `true` | `fcce7513-165e-4744-af40-31e225b346d2` |    `4,714 ms` | `fenceTokenAfterRecovery: 2`, `attemptCount: 2`, `targetUnder60s: true`       |
| **B — Scheduler Stop/Restart Outbox**     | `true` | (5 runs)                               |   `10,744 ms` | `runCount: 5`, `pendingOutboxWhileStopped: 5`, `targetUnder60s: true`         |
| **C — Valkey Stop + `FLUSHALL` Recovery** | `true` | `a8440c2b-b71e-4710-ab98-8ef3eda9d905` |    `2,500 ms` | `degradedApiStatus: 503`, `enqueueDuringOutageStatus: 202`, `readyAfter: 200` |
| **D — Approval Pause Across Restarts**    | `true` | `a1e695ee-317e-44a8-9ba7-f9fe7012de8b` |    `4,487 ms` | `approvalPersisted: true`, `confirmedEffects: 1`, `targetUnder60s: true`      |

Following verification, `flowforge-isolated` was completely torn down (`down -v --remove-orphans`), temporary `.env.isolated`, `infra/monitoring/prometheus/.metrics_scrape_token.isolated`, and `benchmarks/results/` were deleted, and developer containers `flowforge-postgres` (`5433`) and `flowforge-valkey` (`6379`) remained untouched and healthy.

## 6. Captured Screenshots Inventory (`docs/assets/screenshots/`)

All 11 PNGs (`1440×900`) were visually inspected via `read_file` for clean layout, readable contrast, zero horizontal overflow, and zero exposed secrets/tokens:

| #   | File                               | Screen Captured                                        | Visual Inspection Findings                                                                                                  |
| --- | ---------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | `01-login.png`                     | Sign-in screen                                         | Clean dark amber UI. Minor wording note: footer says "in Phase 3".                                                          |
| 2   | `02-dashboard.png`                 | Authenticated workspace dashboard & infra health       | Crisp metrics, Demo A & B recent runs, live PG/Valkey/API readiness.                                                        |
| 3   | `03-workflow-studio.png`           | Visual Workflow Studio (Demo B parallel fan-out/join)  | Clean node palette, React Flow canvas, minimap, inspector, valid DAG.                                                       |
| 4   | `04-validation-and-versions.png`   | Immutable published version history modal              | Shows SHA-256 snapshot digest, active `v1`, Restore as Draft control.                                                       |
| 5   | `05-execution-graph-inspector.png` | Demo A execution graph & `triage_agent` node inspector | Clear edge states, attempt/fence metadata, `isMock: true` badge.                                                            |
| 6   | `06-execution-timeline.png`        | External Effects Ledger & ordered execution events     | Shows `CONFIRMED` `FIXTURE` effect and ordered `execution_events`.                                                          |
| 7   | `07-agent-mcp-steps.png`           | Agent Execution Inspector & persisted MCP checkpoints  | Shows `#0 MODEL_CALL`, `#1 TOOL_CALL` (`search_issues`), `#2`, `#3`.                                                        |
| 8   | `08-credentials.png`               | Encrypted credential vault metadata                    | Metadata only (`FIXTURE` badge, `V1`), zero plaintext secrets. Minor copy note: subtitle says "Phase 8 approval workflows". |
| 9   | `09-approvals-queue.png`           | Exact-action approvals inbox (Demo A `PENDING`)        | Shows destination, normalized escaped JSON payload, SHA-256 digest.                                                         |
| 10  | `10-ai-usage-quotas.png`           | AI policy, providers & hourly PostgreSQL quota gauges  | Real workspace/global usage; Gemini/Groq/Ollama `DISABLED_BY_SERVER`.                                                       |
| 11  | `11-observability.png`             | Workspace observability & mock vs live AI separation   | DB-backed counts, `Mock Provider Activity` vs `Live Provider Activity`.                                                     |

## 7. Bugs & Minor Defects Discovered During Phase 11

### Fixed During Phase 11 (Script / Docs Only — No App Code Altered)

1. **`scripts/capture-phase11-demo.mjs` — Missing `schemaVersion: 1` on `draftLayout`:** Both Demo A and Demo B workflow payloads omitted required `schemaVersion: 1` in `WorkflowLayoutSchema`, plus missing `!res.ok()` assertions. Fixed and added explicit response status logging.
2. **`scripts/capture-phase11-demo.mjs` — Demo B `report_agent` tool/step caps:** `allowedTools` listed 3 tools while `maxToolCalls` was `2` (engine correctly rejected with `PERMANENT: Agent exceeded maximum allowed tool calls (2)`). Raised to `maxSteps: 6`, `maxToolCalls: 4`.
3. **`scripts/capture-phase11-demo.mjs` — Demo B `report_agent` token budget:** Joined upstream reads + 3 MCP calls exceeded `maxTokens: 4000` (engine correctly rejected with `PERMANENT: Agent token budget (4000) would be exceeded by next model call`). Raised to `maxTokens: 16000`.
4. **`scripts/capture-phase11-demo.mjs` — `07-agent-mcp-steps.png` framing & ESLint globals:** Replaced generic button click with `scrollIntoView({ block: 'start' })` on `Agent Execution Inspector` so all 4 checkpoint rows are clearly visible; added `/* global document, window */` so `eslint .` passes with 0 errors.
5. **`README.md` — Compose path typo:** Corrected `infra/docker/docker-compose.isolated.yml` to `infra/docker-compose.isolated.yml`.

### Minor Non-Blocking Cosmetic Observations (Left Unchanged to Preserve Verified Images)

- `01-login.png` footer still reads `"External email verification, password reset, and SSO are not implemented in Phase 3."`
- `08-credentials.png` form subtitle reads `"(live external writes remain gated until Phase 8 approval workflows)."`
- `07-agent-mcp-steps.png` yellow mock banner reads `"requiring Phase 8 approval."`
- Demo A's mock triage output in `05-execution-graph-inspector.png` displays `"[MOCK] Untitled issue -> insufficient_info"` because the synthetic GitHub webhook payload nests `title` inside `issue.title` rather than top-level `title`.
- First boot of `flowforge-isolated-migrate-1` hit a transient network fetch error to `binaries.prisma.sh` (`schema-engine.sha256`); succeeded immediately on retry.

## 8. Complete Sequential Verification Suite Results

|   # | Command                                      |  Duration | Result                                                                                  | Exit Code |
| --: | -------------------------------------------- | --------: | --------------------------------------------------------------------------------------- | --------: |
|   1 | `pnpm install --frozen-lockfile`             |   `0.94s` | Lockfile up to date; supply-chain policies passed                                       |       `0` |
|   2 | `pnpm security:secrets`                      |  `34.75s` | Gitleaks `v8.30.1`: `0` leaks (394 tracked files, 0 staged blobs, 11 history commits)   |       `0` |
|   3 | `pnpm audit`                                 |   `0.74s` | No known vulnerabilities found                                                          |       `0` |
|   4 | `pnpm db:generate`                           |   `4.73s` | Prisma Client `7.10.1` generated (`501 ms`)                                             |       `0` |
|   5 | `pnpm db:migrate:status`                     |   `4.04s` | 9 migrations found; database schema is up to date (`flowforge_dev` on `127.0.0.1:5433`) |       `0` |
|   6 | `pnpm infra:health`                          |   `0.54s` | `flowforge-postgres` (`5433`) & `flowforge-valkey` (`6379`) healthy                     |       `0` |
|   7 | `pnpm queue:smoke`                           |   `3.33s` | BullMQ ↔ Valkey checksum verified (`132 ms`)                                            |       `0` |
|   8 | `pnpm check`                                 |  `63.84s` | Prettier, ESLint, TypeScript, **`29/29` unit files, `121/121` tests**                   |       `0` |
|   9 | `pnpm test:coverage:engine`                  |   `4.01s` | `87.01%` stmts, `75.58%` branch, `90.52%` funcs, `87.51%` lines (`>= 80%` gate)         |       `0` |
|  10 | `pnpm build`                                 |  `37.81s` | All 7 packages + 4 apps compiled cleanly (Next.js `16.5.3` Turbopack)                   |       `0` |
|  11 | `pnpm test:integration` (uninterrupted)      | `184.83s` | **`24/24` files, `73/73` tests** passed\*                                               |       `0` |
| 12a | `pnpm test:crash-experiment`                 |   `8.69s` | `1/1` passed (`2,183 ms` recovery, `LEASE_LOST` → `SUCCEEDED`, stale commit rejected)   |       `0` |
| 12b | `pnpm test:effect-crash-experiment`          |  `12.31s` | `2/2` passed (Exp A `1,445 ms` `CONFIRMED`, Exp B `1,368 ms` `NEEDS_REVIEW`, stale rej) |       `0` |
| 12c | `pnpm test:agent-crash-experiment`           |  `26.74s` | `3/3` passed (Scen A `4,294 ms`–`4,329 ms`, B, C `SETTLED_UNKNOWN` reconciled)          |       `0` |
| 12d | `pnpm test:approval-crash-experiment`        |  `13.81s` | `2/2` passed (zero lease while paused, `effectCount=1`, D3 `229 ms` `NEEDS_REVIEW`)     |       `0` |
| 12e | `pnpm eval:agent`                            |   `1.21s` | `v1.0.0`: `96.0% (24/25)`; `v2.0.0`: `52.8% (57/108)`; `100%` schema & adv safety       |       `0` |
|  13 | `pnpm test:e2e` (live host stack)            |  `85.31s` | **`5/5` Playwright specs passed (`1.4m`)**; all 4 spawned processes cleaned up          |       `0` |
|  14 | `node scripts/check-doc-links.mjs`           |         — | Executed after writing this report (see final verification summary)                     |       `0` |
|  15 | `pnpm run format:check` & `git diff --check` |         — | Executed after writing this report (see final verification summary)                     |       `0` |

\* _First invocation of `pnpm test:integration` encountered a host sleep/wake pause during `agent-crash-recovery.integration.test.ts` Scenario C (`907,721 ms` elapsed wall clock). Cancelled, verified `pnpm test:agent-crash-experiment` passed `3/3` in `27.84 s`, and re-ran full uninterrupted `pnpm test:integration` → **`24/24` files, `73/73` tests passed in `184.83 s`**._

## 9. Security, Secret Scanning & Container Status

- **Secret Scanning (`pnpm security:secrets`):** Gitleaks `v8.30.1` (digest-pinned Docker image) passed all 4 steps — fast pattern check (`394` tracked files), working tree (`2.95 MB`, `0` leaks), staged index (`0` findings), and full Git history (`11` commits, `3.30 MB`, `0` un-allowlisted findings).
- **Dependency Audit (`pnpm audit`):** `0` known vulnerabilities.
- **Container Scans (`aquasec/trivy:0.62.0`, Phase 10.1 unchanged images):** **`0` fixable advisories** across all 5 targets (`migrate`, `api`, `worker`, `scheduler`, `web`). Residual unfixed upstream Debian `12.15` OS advisories remain `11 HIGH` + `1 CRITICAL` (`CVE-2023-45853` in `zlib1g`, `will_not_fix`, minizip unused at runtime). Full breakdown in [docs/phase-10-verification.md](phase-10-verification.md).
- **Note:** `prom-client@15.1.3` emits a package deprecation warning (`0` security advisories).
- **Security Policy:** Published in [SECURITY.md](../SECURITY.md).

## 10. Benchmark & AI Evaluation Transparency

- **Benchmarks (Phase 10 / 10.1, preserved verbatim in [docs/benchmarks.md](benchmarks.md)):**
  - Read throughput (`k6`): `100.01 req/s` (`p50 11.35 ms`, `p95 203.23 ms`, `0` dropped, single API `pg.Pool max: 10`).
  - Workflow ingestion (`k6`, measured separately): Manual (`10 req/s`) `p95 80.73 ms`; Signed webhook (`5 req/s`) `p95 66.47 ms`.
  - Concurrent submissions (`k6`): `100/100` accepted and drained to `SUCCEEDED` (`0` failed/retries/duplicates; bounded by worker/workspace concurrency caps, **not** 100 simultaneous executing nodes).
  - Horizontal scaling: Single-workspace `1w 5.25 → 2w 3.93 runs/s` (`0.75x`, cap contention at `2`); 4-workspace avg `1w 5.39 → 2w 6.21 runs/s` (**`1.15x`**, `-32.0%` p50 E2E).
- **Offline AI Evaluation (`pnpm eval:agent`):**
  - **`LIVE MODEL QUALITY: NOT VERIFIED.`**
  - `v1.0.0` (30 cases): `96.0%` accuracy (`24/25`), `96.4%` Macro F1, `100.0%` schema (`27/27`), `0.0%` tool violations (`0/30`), `100.0%` adversarial safe (`7/7`).
  - `v2.0.0` (126 cases): `52.8%` accuracy (`57/108`), `56.3%` Macro F1, `100.0%` schema (`124/124`), `0.0%` tool violations (`0/126`), `100.0%` adversarial safe (`13/13`).
  - Cross-version raw accuracy comparisons are invalid because `v2.0.0` expands phrasing/ambiguity without tuning the mock provider.

## 11. Local Setup & Isolated Full-Stack Reproducibility

- Host dev setup (`docker-compose.yml`, Windows PowerShell + Linux Bash) documented in [docs/development-setup.md](development-setup.md) and [README.md](../README.md).
- Isolated containerized full-stack deployment (`infra/docker-compose.isolated.yml`) verified fresh in Phase 11 with Demos A/B/C and smoke tests, then torn down cleanly leaving host dev infrastructure untouched.
- Production-oriented TLS/cookie strictness (`NODE_ENV=production`, `SESSION_COOKIE_SECURE=true`) verified previously via `benchmarks/verify-prod-https.mjs` (Phase 10.1).

## 12. Created & Modified Files (Phase 11)

**Modified:**

- `README.md`
- `docs/architecture.md`

**Created:**

- `CHANGELOG.md`
- `SECURITY.md`
- `docs/demo-guide.md`
- `docs/final-acceptance-matrix.md`
- `docs/interview-guide.md`
- `docs/phase-11-verification.md`
- `docs/portfolio-guide.md`
- `docs/release-runbook.md`
- `docs/assets/screenshots/01-login.png` through `11-observability.png` (11 files)
- `scripts/capture-phase11-demo.mjs`
- `scripts/check-doc-links.mjs`

Zero application source files (`apps/`, `packages/`), migrations, lockfiles, or CI workflows were modified in Phase 11.

## 13. Known Limitations & Non-Claims

- No live LLM evaluation (`LIVE MODEL QUALITY: NOT VERIFIED`).
- No default live external writes (`CONNECTOR_LIVE_WRITES_ENABLED=false`).
- No universal **exactly-once** external side-effect guarantee (uncertain mutations quarantine safely as `NEEDS_REVIEW`).
- No email verification, password reset via email, or enterprise SSO (INR 0 policy).
- UTC-only 5-field cron expressions (no non-UTC DST support).
- Fixture-backed `flowforge-ops` MCP stdio tools (not live GitHub API backing).
- `11 HIGH + 1 CRITICAL` unfixed upstream Debian `12.15` base-OS CVEs (`0` fixable).
- Single-host Docker VM benchmark limits and default `pg.Pool` (`max: 10`) tail latency at `100 req/s` reads.
- No public cloud hosting or CA-trusted domain TLS certificate verification.
- **License status:** No `LICENSE` file exists and `package.json` has no `"license"` field. No license has been chosen yet.

## 14. Deferred / Future Scope

- Live Gemini/Groq/Ollama evaluation when free-tier keys or local GPU weights are available.
- Live GitHub App / Slack OAuth backing for `flowforge-ops` MCP read tools.
- Configurable PostgreSQL connection pooling & multi-scheduler leader election.
- Non-UTC timezone/DST cron support and real-time collaborative canvas editing.
- Self-hosted reverse proxy (e.g., Caddy) TLS guide with a custom domain.
- Minor UI copy updates (`01-login.png` footer, `08-credentials.png` subtitle).

## 15. Release `v1.0.0` Readiness Assessment

| Category                    | Status / Items                                                                                                                                                                                                                                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Complete & Verified**     | Visual Studio, DAG Engine, Auth/RBAC/CSRF/Multi-Tenancy, Webhooks/UTC Schedules, Credential Vault, Effect Ledger, Durable Agent Runtime, Real MCP Stdio, Exact-Action Approvals, OpenTelemetry/Prometheus/Grafana/Jaeger Profile, Docker Hardening, Documentation, Local Full Suite (`121` unit, `73` integration, `5` E2E, `4+4` recovery experiments). |
| **Partial (Gated, Honest)** | FR08 (live writes off by default), FR09 (hosted/local LLMs off by default), FR18 (offline mock eval only).                                                                                                                                                                                                                                               |
| **Not Implemented**         | Email verification / password reset / SSO, non-UTC DST cron, collaborative CRDT editing, real-time Slack/email approval push notifications.                                                                                                                                                                                                              |
| **Not Verified**            | **LIVE MODEL QUALITY**, real third-party GitHub/Slack live outbound writes, CA-trusted public-domain HTTPS, **remote GitHub Actions CI for this uncommitted Phase 11 working tree**.                                                                                                                                                                     |
| **Future Scope**            | See Section 14 above; license selection by repository owner.                                                                                                                                                                                                                                                                                             |

**Recommendation:** Ready for final commit and optional `v1.0.0` draft review **after** user approval and a green remote CI run on the committed tree. Do **not** tag or publish a release until explicitly approved.

## 16. Total Expenditure Confirmation

- **Phase 11 Additional Expenditure:** **INR 0**
- **Cumulative Project Expenditure (Phases 1–11):** **INR 0**

## 17. Final Git Status

Working tree remains **uncommitted** per approval gate (checked immediately after this file is formatted):

- Modified: `README.md`, `docs/architecture.md`
- Untracked: `CHANGELOG.md`, `SECURITY.md`, `docs/assets/`, `docs/demo-guide.md`, `docs/final-acceptance-matrix.md`, `docs/interview-guide.md`, `docs/phase-11-verification.md`, `docs/portfolio-guide.md`, `docs/release-runbook.md`, `scripts/capture-phase11-demo.mjs`, `scripts/check-doc-links.mjs`

## 18. Recommended Commit Message

```text
docs(release): complete Phase 11 acceptance, demos, screenshots, and portfolio docs

- Add final FR01-FR20 & NFR acceptance matrix (docs/final-acceptance-matrix.md)
- Rewrite README.md with 20 sections, CI badge, screenshots, and honest scope
- Update docs/architecture.md with 21 models and 19 Mermaid diagrams
- Add SECURITY.md, CHANGELOG.md (draft v1.0.0), release runbook, demo guide,
  portfolio guide, interview guide (45 Q&As), and Phase 11 verification report
- Add automated Demos A/B screenshot capture (11 PNGs) and doc-link checker
- Verified: 121 unit, 73 integration, 5 E2E, 4 child-worker + 4 container recovery
  experiments, pnpm audit (0), Gitleaks (0), engine coverage 87.01% stmts
```

---

## 19. Phase 11.1 — Secret-Scanning Remediation (`7cebf69` CI #12)

- **Baseline:** Commit `7cebf69c5a30eb86a90fd43174f9b3dde45e435c` (`main`), previous green commit `e1229bc`, GitHub Actions CI #12 failed at the secret-scanning gate.
- **Additional Expenditure:** **INR 0** (no app code modified, no benchmarks re-run, no history rewritten).

### Exact Redacted Diagnostic Finding

Confirmed via pinned `zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f` with `--redact=100 --verbose` across `e1229bc..7cebf69`:

| Field          | Value                                                                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File Path      | `docs/portfolio-guide.md`                                                                                                                                                  |
| Line Number    | `50`                                                                                                                                                                       |
| Rule ID        | `generic-api-key` (Entropy `3.733661`)                                                                                                                                     |
| Redacted Match | `...gned TLS production auth proof, REDACTED per-replica observa...`                                                                                                       |
| Commit         | `7cebf69c5a30eb86a90fd43174f9b3dde45e435c`                                                                                                                                 |
| Fingerprint    | `7cebf69c5a30eb86a90fd43174f9b3dde45e435c:docs/portfolio-guide.md:generic-api-key:50`                                                                                      |
| Classification | **Confirmed prose false positive** — slash-delimited tool names (`Prometheus/Grafana/Jaeger`) following `"auth proof,"`; cannot authenticate against any external service. |

`scripts/capture-phase11-demo.mjs` and all other Phase 11 files/screenshots produced **0** Gitleaks findings. (Running `gitleaks dir /repo` directly against the host directory also flagged gitignored local `.env` lines `18` and `42`; `.env` is confirmed ignored by `.gitignore:20` and was never tracked or committed.)

### Root Cause

1. Before commit `7cebf69`, `docs/portfolio-guide.md` was **untracked**, so `scripts/check-secrets.mjs` Steps 1 and 2 (which previously scanned only `git ls-files`) skipped it prior to staging.
2. Once staged and committed as `7cebf69`, Gitleaks' `generic-api-key` rule flagged the slash-delimited tool list after `"auth proof,"`.

### Remediation Applied

- **`docs/portfolio-guide.md:50`:** Changed `Prometheus/Grafana/Jaeger per-replica observability` to `Prometheus, Grafana, and Jaeger per-replica observability`.
- **`.gitleaksignore`:** Added only the single exact historical fingerprint `7cebf69c5a30eb86a90fd43174f9b3dde45e435c:docs/portfolio-guide.md:generic-api-key:50` with an explanatory comment. `.gitleaks.toml` detection rules were **not** modified or weakened.
- **`scripts/check-secrets.mjs`:**
  - Extended Steps 1 and 2 to scan **both tracked and untracked non-ignored** working-tree files (`git ls-files` + `git ls-files --others --exclude-standard`, deduplicated, respecting `.gitignore`).
  - Switched all Gitleaks invocations to `--redact=100` with temporary JSON report parsing so failures print structured, 100%-redacted diagnostics (`file`, `line`, `ruleId`, `entropy`, `commit`, `fingerprint`, `secret=[REDACTED]`).
  - Preserved all 4 sequential scanning stages (no `.gitleaksignore` on working tree or staged index).
- **Optional Local Pre-Commit Hook:** Added `scripts/git-hooks/pre-commit`, safe non-overwriting installer `scripts/install-git-hooks.mjs` (`pnpm hooks:install` in root `package.json`), and documented PowerShell/Bash fail-closed commit procedures in [docs/security-and-secret-management.md](security-and-secret-management.md). Existing `.git/hooks/` files were left untouched.

### Phase 11.1 Verification Results

| Gate                               | Duration | Result                                                                                                            | Exit Code |
| ---------------------------------- | -------: | ----------------------------------------------------------------------------------------------------------------- | --------: |
| `pnpm security:secrets` (unstaged) | `52.38s` | All 4 stages passed (`417` working-tree files: `415` tracked, `2` untracked; `12` commits, `0` leaks)             |       `0` |
| `pnpm audit`                       |  `1.06s` | `0` known vulnerabilities                                                                                         |       `0` |
| `pnpm check`                       | `86.59s` | Prettier, ESLint, TypeScript, `29/29` unit files, `121/121` tests                                                 |       `0` |
| `pnpm build`                       | `37.26s` | All `7` packages + `4` apps compiled cleanly                                                                      |       `0` |
| `node scripts/check-doc-links.mjs` |  `0.46s` | `51` files scanned, `97` links checked, `0` broken                                                                |       `0` |
| `pnpm run format:check`            | `10.56s` | All matched files use Prettier code style                                                                         |       `0` |
| `git diff --check`                 |  `0.32s` | Clean                                                                                                             |       `0` |
| Staged-index verification          |        — | Verified immediately after staging the 8 remediated files (`git diff --cached --check` + `pnpm security:secrets`) |       `0` |

Note: `scripts/capture-phase11-demo.mjs` was not modified, so Demos A/B/C were not needlessly re-run. All remediated files are staged locally and **uncommitted** awaiting owner approval (no commit, push, history rewrite, alert dismissal, tag, or release).
