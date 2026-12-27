# ADR-022: Multi-Stage Docker Containerization and Deployment Topology

- **Status:** Accepted
- **Date:** 2026-12-27
- **Phase:** Phase 10 — Performance Benchmarking, Scalability, Docker Containerization and Deployment

## Context

Prior to Phase 10, Docker Compose managed only infrastructure services (PostgreSQL 17, Valkey 8, and optional Prometheus/Grafana/Jaeger monitoring). All four application processes (`web`, `api`, `worker`, `scheduler`) ran directly on the host machine.

Containerizing the full platform introduced four concrete engineering constraints:

1. **Single-image runtime routing:** Next.js `rewrites()` in `next.config.ts` bakes `API_INTERNAL_BASE_URL` at build time, preventing the same `web` image from routing to `http://api:4000` inside Compose and `http://127.0.0.1:4000` on host dev.
2. **Authenticated container-network metrics scraping:** `authorizeMetricsScrapeRequest()` restricted `Host` headers strictly to loopback names and `host.docker.internal`, blocking Prometheus from scraping `api:4000`, `worker:9464`, and `scheduler:9465` on a Docker bridge network.
3. **Strict developer-environment isolation:** Existing `docker-compose.yml` explicitly names `flowforge-postgres`, `flowforge-valkey`, `flowforge_postgres_data`, `flowforge_valkey_data`, and `flowforge_net`. Changing only the Compose project name would not isolate benchmarks or destructive fault experiments from developer data.
4. **Native binaries & child-process assets:** `@node-rs/argon2`, Prisma 7 (`@prisma/adapter-pg` + generated client), and the bundled MCP stdio server (`packages/agent/dist/mcp/mcp-ops-server-entry.js`) must execute cleanly inside lean, non-root Linux containers.

## Decision

1. **Runtime Next.js API Proxy:** Replaced build-time `rewrites()` with a Node-runtime catch-all App Router handler (`apps/web/src/app/api/v1/[...path]/route.ts`) that reads `API_INTERNAL_BASE_URL` per request, preserves raw body bytes (for webhook HMAC verification), forwards all `Set-Cookie` headers individually, blocks `/api/v1/metrics` (`403`), and leaves the unbuffered SSE route handler untouched.
2. **Explicitly Allowlisted Metrics Service Hostnames:** Added `METRICS_ADDITIONAL_TRUSTED_HOSTS` (RFC-1123 validated CSV) passed to `authorizeMetricsScrapeRequest()`. Defaults remain loopback-only; non-loopback scrapes still require `METRICS_SCRAPE_TOKEN` Bearer auth and reject browser/cookie/forwarding headers.
3. **Pinned Multi-Stage Dockerfile (`infra/docker/Dockerfile`):**
   - Base image pinned to `node:24.24.0-slim` (Debian glibc matching `@node-rs/argon2` Linux native binary and exact parity with local/CI Node 24.24.0).
   - `pnpm@12.30.1` installed only in builder stages (excluded from runtime images).
   - Per-app filtered production dependency stages (`--prod --filter "@flowforge/<app>..."`) preserve pnpm workspace symlinks while minimizing runtime footprint.
   - Five targets: `migrate` (one-shot Prisma 7 `migrate deploy`), `api`, `worker` (includes `mcp-ops-server-entry.js`), `scheduler`, and `web`.
   - All runtime containers run as non-root user `node` (uid `1000`) with zero embedded secrets.
4. **Separate Compose Stacks:**
   - `docker-compose.yml` stays untouched for host-based development (`pnpm infra:up`).
   - `docker-compose.full.yml` provides the canonical production-oriented full-stack deployment (`NODE_ENV=production`, `SESSION_COOKIE_SECURE=true`, required secrets via Compose `:?`, no fixed worker `container_name` or host port so `--scale worker=2` works).
   - `infra/docker-compose.isolated.yml` uses project-scoped volumes, networks, zero hardcoded container names, and non-conflicting loopback ports (`13000`, `14000`, `15434`) for reproducible benchmarking and destructive recovery tests.
5. **Production Security Defaults:** Keep `CONNECTOR_LIVE_WRITES_ENABLED=false`, `AI_HOSTED_PROVIDERS_ENABLED=false`, `OLLAMA_ENABLED=false`, and `OTEL_ENABLED=false`. Local HTTP automated testing uses explicit `NODE_ENV=test` / `SESSION_COOKIE_SECURE=false` in the isolated Compose file without relaxing `NODE_ENV=production` checks.

## Consequences

- **Positive:** One immutable set of container images works across CI, isolated benchmarks, and production-like Compose deployments with zero fixable Trivy vulnerabilities after removing base-image `npm`/`corepack` from the runtime `base` stage. Horizontal worker scaling (`--scale worker=2`) works natively with per-replica Prometheus `dns_sd_configs` scraping using strict `METRICS_ALLOW_SELF_IP_HOST=true` validation (exact RFC1918 `localAddress` match + mandatory Bearer token + zero forbidden headers).
- **Trade-off:** Multi-target Debian-slim images are slightly larger than distroless/alpine images but guarantee reliable glibc compatibility for `@node-rs/argon2`, Prisma, and Node child processes with zero native build toolchain in runtime stages.
- **Limitation:** Zero-cost public hosting remains constrained by free-tier sleep policies, ephemeral filesystems, and credit-card gates; see `docs/deployment.md` for the honest feasibility assessment.
