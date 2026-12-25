# ADR-003: BullMQ 5.81.6 and Valkey 8.1.13-alpine

- **Date:** 2026-12-25
- **Status:** Superseded by [ADR-005](ADR-005-prisma-7-and-bullmq-6-security-upgrade.md) (upgraded to BullMQ 6.9.2 to remediate `semver` and `cron-parser` advisories)

## Context

FlowForge AI needs an open-source, self-hostable queue transport compatible with BullMQ without proprietary licensing concerns.

## Decision

- Use **Valkey `8.1.13-alpine`** (BSD-3-Clause) configured with `--appendonly yes` and `--maxmemory-policy noeviction`.
- Pin **BullMQ `5.81.6`** paired with **`ioredis@5.11.1`** (matching BullMQ 5's own bundled `ioredis` minor version).
- Verify compatibility using a real enqueue → consume → deterministic SHA-256 checksum smoke test and failure-observability test.

## Consequences

- Avoids Redis licensing issues and stays strictly zero-cost.
- PostgreSQL remains the authoritative record of execution state; Valkey/BullMQ provides asynchronous transport only.
