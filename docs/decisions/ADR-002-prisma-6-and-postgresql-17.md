# ADR-002: Prisma 6.19.3 and PostgreSQL 17.12-alpine

- **Date:** 2026-12-25
- **Status:** Superseded by [ADR-005](ADR-005-prisma-7-and-bullmq-6-security-upgrade.md) (Prisma 6 reached EOL on 2026-11-19; upgraded to Prisma 7.10.1)

## Context

PostgreSQL is the canonical durable source of truth for FlowForge AI. On 2026-12-25, `prisma` `latest` was `8.0.1` while `@prisma/client` `latest` was `7.10.1`, creating a major-version split on the default npm tags.

## Decision

- Pin both `prisma` and `@prisma/client` to the matched **6.19.3** maintenance release line.
- Run **PostgreSQL 17.12-alpine** locally via Docker Compose with a persistent named volume and localhost-only port binding.
- Keep `packages/database` strictly server-only and enforce database-level `CHECK` constraints for normalized lowercase `users.email` and `workspaces.slug` in the initial SQL migration.

## Consequences

- Matching CLI and client major/patch versions eliminate generator/runtime skew.
- Clean CJS/ESM compatibility with NestJS 12 and TypeScript 5.9.3 without requiring extra driver adapter configuration in Phase 2.
- Future migrations can extend the schema additively with minimal risk.
