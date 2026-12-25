# ADR-001: Monorepo Layout and Strict TypeScript Baseline

- **Date:** 2026-12-25
- **Status:** Accepted (Phase 2)

## Context

FlowForge AI requires a single repository spanning the Next.js frontend, NestJS API, BullMQ worker, scheduler process, and shared domain packages while remaining zero-cost and portable across Windows and Linux.

## Decision

- Use a **pnpm workspace monorepo** (`pnpm@12.30.1`) with exact pinned dependency versions and a committed `pnpm-lock.yaml`.
- Use **TypeScript 5.9.3** with `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, and `noFallthroughCasesInSwitch: true` in `tsconfig.base.json`.
- Enforce frontend/server package boundaries via ESLint `no-restricted-imports` on `apps/web/**`.
- Use `allowBuilds` in `pnpm-workspace.yaml` to restrict lifecycle scripts to required build/engine packages (`@prisma/client`, `@prisma/engines`, `esbuild`, `prisma`), explicitly denying `@scarf/scarf` and `msgpackr-extract`.

## Consequences

- Shared contracts (`@flowforge/contracts`) eliminate API drift between frontend, API, worker, and scheduler.
- TypeScript 5.9.3 ensures compatibility with `typescript-eslint@8.77.0`, `eslint-config-next@16.5.3`, NestJS decorator metadata, and Prisma 6.x.
