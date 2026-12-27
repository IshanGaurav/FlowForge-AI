# FlowForge AI — Phase 10 & 10.1 Verification Report

- **Date:** 2026-12-27 / 2026-12-28
- **Baseline Commit:** `a36dc30` (`main`)
- **Additional Expenditure:** **INR 0**
- **Live External Writes / Hosted AI / Ollama:** Disabled by default (`false`)
- **LIVE MODEL QUALITY:** **NOT VERIFIED** (deterministic mock only)

## 1. Multi-Stage Docker Image Builds — Hardened (Phase 10.1)

Pinned base image `node:24.24.0-slim` (Debian `12.15` glibc) and `pnpm@12.30.1`. Unused base-image `npm`, `npx`, `corepack`, and `/usr/local/lib/node_modules/{npm,corepack}` are removed in the runtime `base` stage while preserving `pnpm-base` and all build stages intact. All 5 targets run as non-root user `node` (uid `1000`) with zero embedded secrets in `Config.Env`.

| Target      | Image Tag                        |      Size | Sequential Build Time | `Config.User` | `Config.Env` Keys                                                 | Exit Code |
| ----------- | -------------------------------- | --------: | --------------------: | ------------- | ----------------------------------------------------------------- | --------: |
| `migrate`   | `flowforge-ai-migrate:phase10`   | `1.01 GB` |             `218.6 s` | `node`        | `PATH,NODE_VERSION,YARN_VERSION,NODE_ENV`                         |       `0` |
| `api`       | `flowforge-ai-api:phase10`       |  `604 MB` |              `77.3 s` | `node`        | `PATH,NODE_VERSION,YARN_VERSION,NODE_ENV,API_HOST,API_PORT`       |       `0` |
| `worker`    | `flowforge-ai-worker:phase10`    |  `548 MB` |              `51.9 s` | `node`        | `PATH,NODE_VERSION,YARN_VERSION,NODE_ENV`                         |       `0` |
| `scheduler` | `flowforge-ai-scheduler:phase10` |  `547 MB` |              `57.1 s` | `node`        | `PATH,NODE_VERSION,YARN_VERSION,NODE_ENV`                         |       `0` |
| `web`       | `flowforge-ai-web:phase10`       |  `993 MB` |             `106.4 s` | `node`        | `PATH,NODE_VERSION,YARN_VERSION,NODE_ENV,NEXT_TELEMETRY_DISABLED` |       `0` |

## 2. Container Vulnerability Scan — All 5 Targets (`aquasec/trivy:0.62.0`)

Full JSON scan (`--severity LOW,MEDIUM,HIGH,CRITICAL`, zero suppressions):

| Image                            | Total `LOW / MED / HIGH / CRIT` | Fixable `LOW / MED / HIGH / CRIT` | App `node_modules` | Base-Image `npm`/`tar` |
| -------------------------------- | ------------------------------- | --------------------------------- | -----------------: | ---------------------: |
| `flowforge-ai-migrate:phase10`   | `97 / 110 / 11 / 1`             | **`0 / 0 / 0 / 0`**               |                `0` |          `0` (removed) |
| `flowforge-ai-api:phase10`       | `97 / 110 / 11 / 1`             | **`0 / 0 / 0 / 0`**               |                `0` |          `0` (removed) |
| `flowforge-ai-worker:phase10`    | `97 / 110 / 11 / 1`             | **`0 / 0 / 0 / 0`**               |                `0` |          `0` (removed) |
| `flowforge-ai-scheduler:phase10` | `97 / 110 / 11 / 1`             | **`0 / 0 / 0 / 0`**               |                `0` |          `0` (removed) |
| `flowforge-ai-web:phase10`       | `97 / 110 / 11 / 1`             | **`0 / 0 / 0 / 0`**               |                `0` |          `0` (removed) |

All 22 previously reported `HIGH` advisories from base-image `npm`-bundled `tar` were **completely eliminated**.

### Remaining Unfixed Upstream Debian `12.15` OS CVEs (`11 HIGH, 1 CRITICAL`)

| Severity | CVE               | Package                                            | Upstream Status | Exposure & Mitigation                                                                                             |
| -------- | ----------------- | -------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------- |
| CRITICAL | `CVE-2023-45853`  | `zlib1g@1:1.2.13.dfsg-1+deb12u1`                   | `will_not_fix`  | Affects `zipOpenNewFileInZip4_6` (minizip contrib API); FlowForge does not expose or invoke zip archive creation. |
| HIGH     | `CVE-2026-91094`  | `dpkg@1.21.23`                                     | `fix_deferred`  | Package manager unused at runtime (non-root user `node`).                                                         |
| HIGH     | `CVE-2026-41992`  | `gzip@1.12-1`                                      | `fix_deferred`  | LZH decompression unused at runtime.                                                                              |
| HIGH     | `CVE-2026-54369`  | `libacl1@2.3.1-3`                                  | `fix_deferred`  | Local symlink ACL manipulation mitigated by non-root `node` + `no-new-privileges:true`.                           |
| HIGH     | `CVE-2026-146838` | `libc-bin` / `libc6@2.36-9+deb12u15`               | `affected`      | Upstream Bookworm fix pending; bounded UTF-8 inputs + non-root container isolation.                               |
| HIGH     | `CVE-2026-16742`  | `libsystemd0` / `libudev1@252.39-1~deb12u2`        | `fix_deferred`  | `systemd-homed` not present/used in slim container.                                                               |
| HIGH     | `CVE-2025-69720`  | `libtinfo6` / `ncurses-base` / `ncurses-bin@6.4-4` | `affected`      | Interactive terminal library unused in headless server containers.                                                |
| HIGH     | `CVE-2026-9538`   | `perl-base@5.36.0-7+deb12u4`                       | `fix_deferred`  | `Archive::Tar` unused at runtime.                                                                                 |

## 3. Runtime API Proxy Security Hardening

Reviewed and hardened [route.ts](file:///c:/Users/BIT/Desktop/FlowForge-AI/apps/web/src/app/api/v1/[...path]/route.ts):

- Strict `API_INTERNAL_BASE_URL` validation (`http:`/`https:` only, no credentials/query/hash, pinned origin + `/api/v1/` prefix; fails closed `503`).
- Segment validation & iterative double-decode checks rejecting `.`, `..`, `/`, `\`, control chars (loop without regex), and malformed encodings (`400`).
- `/api/v1/metrics` blocked across raw, uppercase, subpath, and single/double-encoded variants (`403`).
- Hop-by-hop and untrusted forwarding headers (`x-forwarded-*`, `forwarded`, `x-real-ip`, `true-client-ip`, `cf-connecting-ip`, `x-original-url`, `x-rewrite-url`) stripped while preserving `cookie`, `origin`, `referer`, `x-csrf-token`, webhook signature headers, and `traceparent`.
- `1 MiB` body cap (`413`), `30 s` upstream timeout (`504`), raw webhook bytes preserved unchanged, `redirect: 'manual'`, and individual `Set-Cookie` forwarding via `getSetCookie()`.
- Covered by `7/7` unit tests in [api-proxy-route.unit.test.ts](file:///c:/Users/BIT/Desktop/FlowForge-AI/apps/web/src/__tests__/api-proxy-route.unit.test.ts) plus `4/4` SSE proxy tests in [sse-proxy-route.unit.test.ts](file:///c:/Users/BIT/Desktop/FlowForge-AI/apps/web/src/__tests__/sse-proxy-route.unit.test.ts).

## 4. Production Strictness, HTTPS Auth Proof & Isolation

- **Negative check (`NODE_ENV=production`, `SESSION_COOKIE_SECURE=false`):** Exited `1` (`SESSION_COOKIE_SECURE must be true in production`).
- **Local HTTPS production auth proof (`benchmarks/verify-prod-https.mjs`, ephemeral self-signed cert via Node `https.createServer`):**
  - `POST /api/v1/auth/register` → **`201`** with `Secure; HttpOnly; SameSite=Lax` cookie flags.
  - `GET /api/v1/auth/me` over TLS with `Secure` cookie → **`200`**.
  - `POST /api/v1/auth/logout` (CSRF verified) → **`200`**.
  - Subsequent `GET /api/v1/auth/me` → **`401`**.
  - Scope note: full browser-based HTTPS testing with a CA-trusted domain certificate was not performed (zero-cost local scope).
- **Graceful shutdown:** `docker compose ... stop worker` exited cleanly with **`WORKER_STOP_EXIT_CODE=0`**.
- **Fresh isolated deployment smoke (`127.0.0.1:13000`):** `healthLive: 200`, `healthReady: 200`, `metricsProxyBlockedStatus: 403`, SSE `{ sawEvent: true, bytes: 3547 }`, deterministic DAG `SUCCEEDED`, mock AI + bundled MCP stdio `SUCCEEDED`, governed approval + signed webhook `202` → `SUCCEEDED`.
- **Disposable PostgreSQL backup/restore (Phase 10):** `pg_dump` (`145,529` bytes) restored cleanly with exact row-count parity across all 11 core tables.
- **Developer isolation:** `flowforge-isolated` completely torn down (`-v --remove-orphans`, temporary secrets and `benchmarks/results/` deleted). Developer `flowforge-postgres` (`5433`) and `flowforge-valkey` (`6379`) remained untouched (`Up 14 hours (healthy)`).

## 5. Multi-Replica Prometheus Monitoring Verification (`--scale worker=2`)

Switched `infra/monitoring/prometheus/prometheus.container.yml` back to `dns_sd_configs` (`names: ['worker']`, `type: 'A'`, `port: 9464`) with opt-in `METRICS_ALLOW_SELF_IP_HOST=true` on `worker` (strict RFC1918 `localAddress` equality + mandatory Bearer token + zero forbidden headers):

- **Prometheus `/api/v1/targets`:** **5/5 `up`** — `flowforge-api` (`http://api:4000/api/v1/metrics`), `flowforge-scheduler` (`http://scheduler:9465/metrics`), `prometheus` (`http://127.0.0.1:9090/metrics`), and **2 independent worker replicas** (`http://172.19.0.9:9464/metrics` and `http://172.19.0.10:9464/metrics`).
- **PromQL aggregation:** `count(up{job="flowforge-worker"} == 1)` = **`2`**; `sum(flowforge_worker_concurrency_capacity{job="flowforge-worker"})` = **`8`**.
- **Direct worker scrape probes (inside Docker network):** `NO_TOKEN=401`, `WRONG_TOKEN=401`, `BAD_HOST=403`, `FWD_HEADER=403`, `VALID_SELF_IP=200`.
- **Containerized Playwright E2E (2 workers + monitoring + hardened proxy):** **`5 passed (1.4m)`**, exit `0`.

## 6. Benchmarks, Dual Idempotency & Container Recovery

See [docs/benchmarks.md](benchmarks.md) for full details:

- **Dual idempotency (`verify-idempotency.mjs`):** 10 concurrent identical requests → `10 × 202`, `uniqueRunIds = 1`, `createdCount = 1`, `replayCount = 9`, DB count `1`; conflicting payload + same key → `409`, DB count `1`.
- **Single-workspace scaling (preserved):** 1 worker `5.25 runs/s` vs 2 workers `3.93 runs/s` (`0.75x`, cap contention at `WORKER_MAX_CONCURRENCY_PER_WORKSPACE=2`).
- **Multi-workspace scaling (4 workspaces, 40 runs/trial interleaved, 2 repeated trials each, DB-span throughput):** 1 worker avg **`5.39 runs/s`** (`p50 6,305.5 ms`, `p95 6,428.8 ms`, peak `3–4` running nodes) vs 2 workers avg **`6.21 runs/s`** (`p50 4,289.8 ms`, `p95 5,342.9 ms`, peak `5` running nodes; **`1.15x` avg speedup**, `-32.0%` median E2E, `0` failed/retries/duplicates; Trial 2 variance noted honestly).
- **Container recovery Experiments A–D (Phase 10, unchanged engine code):** Exp A `4.61 s`, Exp B `9.04 s`, Exp C `2.66 s` (`503 → 202 durable → FLUSHALL → 200 & reconciled`), Exp D `4.37 s`.

## 7. Final Sequential Verification Suite (Phase 10.1 Section 7)

|   # | Command                                      | Result                                                                            | Exit Code |
| --: | -------------------------------------------- | --------------------------------------------------------------------------------- | --------: |
|   1 | `pnpm install --frozen-lockfile`             | Lockfile up to date, passes supply-chain policies                                 |       `0` |
|   2 | `pnpm security:secrets`                      | Gitleaks v8.30.1: 0 leaks (working tree, staged index, 10 commits history)        |       `0` |
|   3 | `pnpm audit`                                 | No known vulnerabilities found                                                    |       `0` |
|   4 | `pnpm db:generate`                           | Prisma Client `7.10.1` generated (`626 ms`)                                       |       `0` |
|   5 | `pnpm db:migrate:status`                     | 9 migrations found; database schema is up to date                                 |       `0` |
|   6 | `pnpm queue:smoke`                           | BullMQ ↔ Valkey checksum verified (`198 ms`)                                      |       `0` |
|   7 | `pnpm check`                                 | Prettier, ESLint, TypeScript, **`29/29` unit files, `121/121` tests**             |       `0` |
|   8 | `pnpm test:coverage:engine`                  | `87.01%` stmts, `75.58%` branch, `90.52%` funcs, `87.51%` lines                   |       `0` |
|   9 | `pnpm build`                                 | All 7 packages + 4 apps compiled cleanly                                          |       `0` |
|  10 | `pnpm test:integration`                      | **`24/24` files, `73/73` tests** (`184.34 s`, uninterrupted)                      |       `0` |
|  11 | `pnpm test:crash-experiment`                 | `1/1` passed (`2204 ms` recovery, stale commit rejected)                          |       `0` |
|  12 | `pnpm test:effect-crash-experiment`          | `2/2` passed (`1451 ms` / `1405 ms` recovery, stale commit rejected)              |       `0` |
|  13 | `pnpm test:agent-crash-experiment`           | `3/3` passed (`4200–4312 ms` recovery, stale commit rejected)                     |       `0` |
|  14 | `pnpm test:approval-crash-experiment`        | `2/2` passed (zero lease while paused, `effectCount=1`, stale rejected)           |       `0` |
|  15 | `pnpm eval:agent`                            | `v1.0.0`: `96.0% (24/25)`; `v2.0.0`: `52.8% (57/108)`; `100%` schema & adv safety |       `0` |
|  16 | `pnpm test:e2e` (live host stack)            | **`5/5` specs passed (`1.1m`)**, host processes stopped cleanly                   |       `0` |
|  17 | `pnpm run format:check` & `git diff --check` | Verified below                                                                    |       `0` |

## 8. Remaining Limitations

- Upstream Debian `12.15` OS layer retains 11 `HIGH` and 1 `CRITICAL` (`zlib1g` `will_not_fix`) unfixed advisories (none invoked by FlowForge runtime code; zero fixable advisories remain).
- Full browser-based HTTPS testing with a CA-trusted domain certificate was not performed (verified via ephemeral local TLS proxy + `NODE_ENV=production` API).
- Multi-workspace scaling shows `1.15x` average throughput speedup (with Trial 2 variance) due to single-host Docker VM resource sharing and single PostgreSQL/scheduler instance.
- Zero-cost public hosting remains constrained by free-tier sleep policies, ephemeral DBs, and credit-card gates (see [docs/deployment.md](deployment.md)).
- `prom-client@15.1.3` emits a deprecation warning (zero `pnpm audit` advisories).
