# FlowForge AI — Release & Operations Runbook

## 1. First-Time Setup & Deployment

See [docs/development-setup.md](development-setup.md) for host-based development and [docs/deployment.md](deployment.md) for canonical Docker Compose deployment.

### Production-Oriented Full-Stack Compose (`docker-compose.full.yml`)

1. Generate strong secrets without printing values:
   ```bash
   node scripts/generate-deploy-env.mjs --out .env.deploy --token-file infra/monitoring/prometheus/.metrics_scrape_token.deploy
   ```
2. Build all 5 pinned non-root images sequentially (recommended on `<= 4 GiB` Docker VMs):
   ```bash
   for t in migrate api worker scheduler web; do
     docker build --target "$t" -t "flowforge-ai-$t:phase10" -f infra/docker/Dockerfile .
   done
   ```
3. Configure HTTPS TLS termination (e.g., Caddy or Nginx) in front of `web:3000` before setting `NODE_ENV=production` (`SESSION_COOKIE_SECURE=true` is mandatory and fail-fast enforced).
4. Start the stack (`migrate` runs automatically before `api`, `worker`, and `scheduler`):
   ```bash
   PROMETHEUS_METRICS_TOKEN_FILE=./infra/monitoring/prometheus/.metrics_scrape_token.deploy \
     docker compose --env-file .env.deploy -f docker-compose.full.yml up -d
   ```

## 2. Environment & Secret Management

- Never commit `.env`, `.env.deploy`, `.env.isolated`, private keys, or `.metrics_scrape_token*`.
- Mandatory variables for `docker-compose.full.yml`: `POSTGRES_PASSWORD`, `CSRF_SECRET` (≥ 32 chars), `CREDENTIAL_ENCRYPTION_KEYS` (`v1:<base64-32-bytes>`), `METRICS_SCRAPE_TOKEN` (for non-loopback/production scraping), and `GRAFANA_ADMIN_PASSWORD` (when `--profile monitoring` is enabled).
- Safe defaults kept enabled: `CONNECTOR_LIVE_WRITES_ENABLED=false`, `AI_HOSTED_PROVIDERS_ENABLED=false`, `OLLAMA_ENABLED=false`, `OTEL_ENABLED=false`.
- **Key Rotation:** Append the new key version (`CREDENTIAL_ENCRYPTION_KEYS=v1:<old>,v2:<new>`), set `CREDENTIAL_ENCRYPTION_KEY_VERSION=v2`, deploy, and re-encrypt stored credentials using `reEncryptWithActiveKey: true`. Do **not** remove `v1` until all rows migrate.
- Back up `CREDENTIAL_ENCRYPTION_KEYS` separately from PostgreSQL dumps; losing master keys renders encrypted credentials unrecoverable.

## 3. Upgrade & Prisma Migration Strategy

All schema changes use **additive, non-destructive** Prisma 7 migrations (`packages/database/prisma/migrations/`).

1. Take a verified PostgreSQL backup (Section 4) before upgrading.
2. Pull/build the new image tag (`FLOWFORGE_IMAGE_TAG=<tag>`).
3. Run the one-shot `migrate` container before restarting application services:
   ```bash
   docker compose --env-file .env.deploy -f docker-compose.full.yml run --rm migrate
   ```
4. Recreate `api`, `worker`, `scheduler`, and `web` containers cleanly.
5. Verify `/api/v1/health/live`, `/api/v1/health/ready`, and smoke checks.

## 4. Backup & Restore

```bash
# Backup (inside container)
docker compose --env-file .env.deploy -f docker-compose.full.yml \
  exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists > flowforge_backup.sql

# Restore into a disposable verification DB first
docker compose --env-file .env.deploy -f docker-compose.full.yml \
  exec -T postgres createdb -U "$POSTGRES_USER" flowforge_restore_verify

docker compose --env-file .env.deploy -f docker-compose.full.yml \
  exec -T postgres psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d flowforge_restore_verify < flowforge_backup.sql
```

Compare row counts across `users`, `workspaces`, `workflows`, `workflow_versions`, `workflow_runs`, `node_runs`, `edge_runs`, `execution_events`, `effects`, `approvals`, and `audit_events` before cutting over.

## 5. Rollback Considerations

- **Application rollback:** Re-deploy the previous immutable container image tag (`FLOWFORGE_IMAGE_TAG=<prev>`).
- **Database migrations:** Prefer **forward-only** additive migrations. Avoid destructive down-migrations on live data; if an incompatible schema issue occurs, restore the pre-upgrade PostgreSQL backup into a fresh database and point `DATABASE_URL` to it.
- Never reset `workflow_versions` or `workflow_runs` referenced by historical audits/effects.

## 6. Health Checks

| Endpoint / Probe                                | Expected Result                    | Meaning                                 |
| ----------------------------------------------- | ---------------------------------- | --------------------------------------- |
| `GET /api/v1/health/live`                       | `200 OK`                           | API process event loop responsive       |
| `GET /api/v1/health/ready`                      | `200 OK` (`503` if PG/Valkey down) | PostgreSQL & Valkey reachable           |
| `GET http://web:3000/login`                     | `200 OK`                           | Next.js web server serving routes       |
| `GET http://web:3000/api/v1/metrics`            | `403 Forbidden`                    | Metrics properly blocked from web proxy |
| `GET http://api:4000/api/v1/metrics` (no token) | `401 Unauthorized`                 | Scrape bearer auth enforced             |

## 7. Worker & Scheduler Troubleshooting

- **Runs stuck in `QUEUED`:** Check `scheduler` logs for outbox dispatch errors and inspect `SELECT status, count(*) FROM outbox GROUP BY status;`. Verify Valkey connectivity (`valkey-cli PING`).
- **Node stuck in `RUNNING` after worker crash:** Verify `scheduler` is running; `RecoveryReconciler` reaps expired leases (`lease_until < NOW()`), writes a `LEASE_LOST` attempt, increments `dispatch_generation`, and re-enqueues via outbox automatically.
- **Work stuck in `NEEDS_REVIEW`:** External effect had an ambiguous outcome after submission. **Do not** blindly resend. Inspect the `Effect` record, check external provider state, and run read-only reconciliation (`POST /api/v1/workspaces/:wid/runs/:rid/effects/:eid/reconcile`).
- **Pending approvals not progressing:** Approvals hold zero worker leases while `WAITING_APPROVAL`. Verify approval expiry (`expires_at`) and that an `OWNER` or `APPROVER` submits the decision with matching `expectedProposalDigest`.

## 8. Queue Reconciliation (Valkey Loss)

PostgreSQL is the sole authoritative state. If Valkey restarts empty or loses queue data:

1. Restore Valkey (`valkey-cli PING` → `PONG`).
2. Confirm `scheduler` is healthy.
3. `OutboxDispatcher` and `RecoveryReconciler` automatically re-enqueue `PENDING` outbox records and stale `READY` nodes past `SCHEDULER_RECONCILE_GRACE_MS` without duplicating logical node executions or bypassing effect checks.
4. Confirm `GET /api/v1/health/ready` returns `200 OK` and queued runs drain to terminal states.

## 9. Monitoring

Start the optional authenticated monitoring profile (`--profile monitoring` with `OTEL_ENABLED=true`):

- **Prometheus:** `http://127.0.0.1:9090` (all targets `up`; worker replicas discovered individually via `dns_sd_configs` with `METRICS_ALLOW_SELF_IP_HOST=true`).
- **Grafana:** `http://127.0.0.1:3001` (anonymous access disabled; login with `GRAFANA_ADMIN_USER`/`GRAFANA_ADMIN_PASSWORD`).
- **Jaeger:** `http://127.0.0.1:16686` (correlated traces across `@flowforge/api`, `@flowforge/scheduler`, `@flowforge/worker`).

See [docs/observability.md](observability.md).

## 10. Incident Response Summary

1. **Suspected secret leak:** Immediately revoke/rotate the credential at its provider, rotate `CREDENTIAL_ENCRYPTION_KEYS` / `CSRF_SECRET` if affected, check `audit_events`, and scan via `pnpm security:secrets`.
2. **Unauthorized action attempt:** Disable live writes (`CONNECTOR_LIVE_WRITES_ENABLED=false`), pause affected triggers, revoke compromised workspace memberships/credentials, and preserve `audit_events` + `execution_events`.
3. **Database or queue outage:** Monitor `/api/v1/health/ready` (`503`). PostgreSQL continues accepting durable runs when Valkey is down; rate-limited endpoints (auth/webhooks) fail closed (`503`). Restore dependencies and verify reconciliation.

## 11. Release Acceptance & Rollback Criteria

- **Accept release only when:** `pnpm check`, `pnpm test:coverage:engine`, `pnpm build`, `pnpm test:integration`, all 4 crash experiments, `pnpm eval:agent`, `pnpm test:e2e`, `pnpm security:secrets`, `pnpm audit`, `node scripts/check-doc-links.mjs`, and isolated container smoke all exit `0`, and Trivy reports `0` fixable `HIGH`/`CRITICAL` vulnerabilities.
- **Rollback immediately if:** migrations fail, readiness stays `503` > 2 min, stale-worker commits succeed, duplicate external effects occur, authentication cookies lose `Secure` in production, or secret leakage is detected.
