# FlowForge AI — Deployment Guide

## Architecture Overview

FlowForge AI runs as five container targets built from [infra/docker/Dockerfile](file:///c:/Users/BIT/Desktop/FlowForge-AI/infra/docker/Dockerfile) alongside PostgreSQL 17, Valkey 8, and optional Prometheus/Grafana/Jaeger monitoring:

- **`migrate`** — One-shot Prisma 7 migration runner (`prisma migrate deploy`); exits after applying incremental migrations.
- **`api`** — NestJS HTTP API (`:4000`, healthcheck `/api/v1/health/ready`, Prometheus `/api/v1/metrics`).
- **`worker`** — BullMQ durable execution worker + bundled read-only MCP stdio server (`mcp-ops-server-entry.js`). Designed with **no fixed `container_name` or host port** so horizontal scaling (`--scale worker=2`) works natively.
- **`scheduler`** — Transactional outbox dispatcher, expired-lease recovery reconciler, approval expiry reaper, and cron schedule trigger runner.
- **`web`** — Next.js App Router production server (`:3000`) with a **runtime** same-origin API proxy (`/api/v1/[...path]`), unbuffered SSE stream proxy (`/api/v1/workspaces/[wid]/runs/[rid]/events/stream`), and hard `403` denial on `/api/v1/metrics`.

All application containers run as non-root user `node` (uid `1000`), use `no-new-privileges:true`, remove base-image `npm`/`npx`/`corepack` from the runtime `base` stage, and contain zero embedded secrets or devDependencies.

### Runtime Same-Origin API Proxy Security

`apps/web/src/app/api/v1/[...path]/route.ts` reads `API_INTERNAL_BASE_URL` at runtime and enforces:

- Strict upstream URL validation (`http:`/`https:` only, no credentials/query/hash, pinned origin and `/api/v1/` prefix; fails closed with `503`).
- Segment & double-decode traversal rejection (`.` / `..` / `/` / `\` / control chars → `400`).
- `/api/v1/metrics` denial across raw, uppercase, subpath, and encoded variants (`403`).
- Stripping of hop-by-hop and untrusted client forwarding headers (`x-forwarded-*`, `forwarded`, `x-real-ip`, `true-client-ip`, `cf-connecting-ip`, `x-original-url`, `x-rewrite-url`).
- `1 MiB` request body cap (`413`), `30 s` upstream timeout (`504`), raw webhook bytes preserved unchanged, `redirect: 'manual'`, and individual `Set-Cookie` forwarding via `getSetCookie()`.

## Compose Profiles & Isolation

| File                                                                                                             | Purpose                                                                                                   | Touches Dev Volumes?                                    |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| [docker-compose.yml](file:///c:/Users/BIT/Desktop/FlowForge-AI/docker-compose.yml)                               | Host-based local development (`pnpm infra:up`: Postgres on `5433`, Valkey on `6379`, optional monitoring) | Yes (dev stack)                                         |
| [docker-compose.full.yml](file:///c:/Users/BIT/Desktop/FlowForge-AI/docker-compose.full.yml)                     | Canonical production-oriented full-stack deployment (`NODE_ENV=production`, `SESSION_COOKIE_SECURE=true`) | No (`full_*` volumes)                                   |
| [infra/docker-compose.isolated.yml](file:///c:/Users/BIT/Desktop/FlowForge-AI/infra/docker-compose.isolated.yml) | Strictly isolated benchmark, deployment smoke, and recovery test stack (`13000`, `14000`, `15434`)        | No (`isolated_*` volumes, no hardcoded container names) |

## Built Production Images (Phase 10.1 Hardened — Measured)

All 5 targets build from [infra/docker/Dockerfile](file:///c:/Users/BIT/Desktop/FlowForge-AI/infra/docker/Dockerfile) (pinned `node:24.24.0-slim` and `pnpm@12.30.1`, non-root user `node`, `npm`/`npx`/`corepack` removed from runtime `base` stage):

| Image Target | Tag                              |      Size | Build Time | Non-Root User | Fixable Trivy Vulns |
| ------------ | -------------------------------- | --------: | ---------: | ------------- | ------------------- |
| `api`        | `flowforge-ai-api:phase10`       |  `604 MB` |   `77.3 s` | `node`        | `0`                 |
| `worker`     | `flowforge-ai-worker:phase10`    |  `548 MB` |   `51.9 s` | `node`        | `0`                 |
| `scheduler`  | `flowforge-ai-scheduler:phase10` |  `547 MB` |   `57.1 s` | `node`        | `0`                 |
| `web`        | `flowforge-ai-web:phase10`       |  `993 MB` |  `106.4 s` | `node`        | `0`                 |
| `migrate`    | `flowforge-ai-migrate:phase10`   | `1.01 GB` |  `218.6 s` | `node`        | `0`                 |

## Multi-Replica Worker Prometheus Monitoring

`infra/monitoring/prometheus/prometheus.container.yml` discovers every scaled `worker` replica via `dns_sd_configs` (`names: ['worker']`, `type: 'A'`, `port: 9464`). To keep strict `Host` validation intact without trusting arbitrary IPs or weakening bearer authentication, `worker` enables `METRICS_ALLOW_SELF_IP_HOST=true`:

- Accepts an RFC1918 IP-literal `Host` header **only** when it strictly matches the socket's own `localAddress`.
- Still rejects missing/invalid `Authorization: Bearer <METRICS_SCRAPE_TOKEN>` (`401`), mismatched IPs (`403`), public IPs (`403`), and browser/cookie/forwarding headers (`403`).
- Verified live with `--scale worker=2`: `count(up{job="flowforge-worker"} == 1) == 2` and `sum(flowforge_worker_concurrency_capacity{job="flowforge-worker"}) == 8`.

## Generating Secrets Safely

Never commit `.env`, `.env.isolated`, `.env.deploy`, or scrape token files. Generate high-entropy local deployment secrets without printing values:

```bash
node scripts/generate-deploy-env.mjs --out .env.isolated --token-file infra/monitoring/prometheus/.metrics_scrape_token.isolated
```

Required secrets in `docker-compose.full.yml`:

- `POSTGRES_PASSWORD`
- `CSRF_SECRET` (minimum 32 characters)
- `CREDENTIAL_ENCRYPTION_KEYS` (`v1:<base64-32-bytes>`, supports rotation e.g. `v1:...,v2:...`)
- `METRICS_SCRAPE_TOKEN` (required for any non-loopback or production Prometheus scrape)
- `GRAFANA_ADMIN_PASSWORD` (required only when enabling `--profile monitoring`)

## Production HTTPS vs Local Loopback HTTP Mode

- **Production (`docker-compose.full.yml`):** Defaults to `NODE_ENV=production` and `SESSION_COOKIE_SECURE=true`. `@flowforge/api` fails fast on startup if `NODE_ENV=production` and `SESSION_COOKIE_SECURE=false` or `CREDENTIAL_ENCRYPTION_KEYS` is empty. Terminate TLS at a reverse proxy (e.g., Caddy or Nginx) in front of `web:3000` before exposing over HTTPS.
  - **Verified locally (Phase 10.1):** `benchmarks/verify-prod-https.mjs` confirmed negative rejection (`exit 1` with `SESSION_COOKIE_SECURE=false`) and real TLS authentication over `https://127.0.0.1:13443` (`register -> 201` with `Secure; HttpOnly; SameSite=Lax`, `me -> 200`, `logout -> 200`, post-logout `me -> 401`). Full browser-based HTTPS testing with a CA-trusted domain certificate was not performed (zero-cost local scope).
- **Local Loopback Automated Testing (`infra/docker-compose.isolated.yml`):** Runs explicitly with `NODE_ENV=test` and `SESSION_COOKIE_SECURE=false`, bound strictly to `127.0.0.1`. This preserves production secure-cookie validation unchanged.

## Safe Defaults

All deployment stacks keep these strict zero-cost and governance defaults enabled:

- `CONNECTOR_FIXTURE_MODE_ENABLED=true`
- `CONNECTOR_LIVE_WRITES_ENABLED=false`
- `AI_HOSTED_PROVIDERS_ENABLED=false`
- `OLLAMA_ENABLED=false`
- `OTEL_ENABLED=false` (opt in with `--profile monitoring`)
- No automatic development seed runs in containerized deployments.

## Building & Running

```bash
# Build all 5 production container targets
docker compose --env-file .env.isolated -f docker-compose.full.yml build

# Start isolated deployment (fresh database, auto-runs one-shot migrations)
pnpm docker:isolated:up

# Scale workers horizontally to 2 replicas
docker compose -p flowforge-isolated --env-file .env.isolated -f infra/docker-compose.isolated.yml up -d --scale worker=2

# Enable optional authenticated monitoring (Prometheus, Grafana, Jaeger)
OTEL_ENABLED=true docker compose -p flowforge-isolated --env-file .env.isolated -f infra/docker-compose.isolated.yml --profile monitoring up -d
```

## Database Backup & Restore Procedure

Always run backups against the target PostgreSQL instance using custom or plain SQL dumps:

```bash
# Backup (inside container, zero external exposure)
docker compose -p flowforge-isolated --env-file .env.isolated -f infra/docker-compose.isolated.yml \
  exec -T postgres pg_dump -U flowforge_iso -d flowforge_iso --clean --if-exists > backup.sql

# Restore into a separate verification database first
docker compose -p flowforge-isolated --env-file .env.isolated -f infra/docker-compose.isolated.yml \
  exec -T postgres createdb -U flowforge_iso flowforge_restore_test

docker compose -p flowforge-isolated --env-file .env.isolated -f infra/docker-compose.isolated.yml \
  exec -T postgres psql -U flowforge_iso -d flowforge_restore_test < backup.sql
```

Store encrypted credential master keys (`CREDENTIAL_ENCRYPTION_KEYS`) separately from database backups; losing master keys makes encrypted credentials permanently unrecoverable.

## Zero-Cost Public Hosting Feasibility Assessment (INR 0)

Per the strict **INR 0** budget (no paid plans, no credit card gates, no trial dependencies), no public deployment was provisioned. Current zero-cost hosting trade-offs:

| Platform / Option                    | INR 0 Without Card?                                                                                      | Fit for FlowForge AI (Web + API + Worker + Scheduler + Postgres + Valkey)                                                 | Verdict                               |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| **Render Free Tier**                 | Card often required for some services; free web sleeps after 15 min; free Postgres expires after 30 days | Cannot host always-on Worker + Scheduler reliably; ephemeral Postgres expires                                             | **Not suitable** as full durable demo |
| **Fly.io / Railway / Cloud VMs**     | Trial/usage caps or payment verification typically required                                              | Risks violating strict zero-card / zero-cost rule                                                                         | **Not suitable**                      |
| **Oracle Cloud Always Free**         | Requires credit/debit card verification at signup                                                        | Technically strong RAM/CPU for Docker Compose, but fails strict no-card constraint                                        | **Deferred** (card gate)              |
| **Self-Hosted Local Docker Compose** | Yes (INR 0, zero cards, zero accounts)                                                                   | Runs the complete multi-service stack, persistent PostgreSQL + Valkey, scaling, and authenticated monitoring reproducibly | **Primary recommended demo mode**     |
| **GitHub Actions CI**                | Yes (public repo free tier)                                                                              | Builds all 5 images and executes the full isolated smoke + E2E suite on every push                                        | **Active verification path**          |

For portfolio reviews, running the documented `docker-compose.full.yml` / `infra/docker-compose.isolated.yml` stack locally (or walking through recorded screenshots, CI artifacts, and verification logs) demonstrates full production-oriented architecture with strictly INR 0 spend and zero leaked credentials.
