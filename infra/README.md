# Infrastructure (`infra/`)

In Phase 2, the root [`docker-compose.yml`](../docker-compose.yml) provisions the two stateful local dependencies:

1. **PostgreSQL** (`postgres:17.12-alpine`) — bound to `127.0.0.1:5432`, persistent named volume `flowforge_postgres_data`, `pg_isready` healthcheck, `no-new-privileges:true`.
2. **Valkey** (`valkey/valkey:8.1.13-alpine`) — bound to `127.0.0.1:6379`, AOF enabled with `--maxmemory-policy noeviction` (recommended for BullMQ), persistent named volume `flowforge_valkey_data`, `valkey-cli ping` healthcheck, `no-new-privileges:true`.

Both services communicate over the private bridge network `flowforge_net`. Only localhost ports (`127.0.0.1`) are exposed for host-based development.

## Path to Full Containerization (Later Phases)

In subsequent phases, multi-stage Alpine Dockerfiles will be added for:

- `apps/api` (NestJS production bundle, non-root `node` user)
- `apps/web` (Next.js standalone output, non-root `node` user)
- `apps/worker` (BullMQ worker replicas with graceful `SIGTERM` drain)
- `apps/scheduler` (singleton scheduler/reconciler with leader safety)

Optional Compose profiles will cover local Ollama and observability services (OpenTelemetry Collector, Prometheus, Grafana) without requiring paid services.
