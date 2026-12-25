# ADR-004: NestJS 12 API and Next.js 16 Web Boundaries

- **Date:** 2026-12-25
- **Status:** Accepted (Phase 2)

## Context

FlowForge AI separates the developer web UI from backend HTTP API, worker, and scheduler runtimes to maintain clear security, scaling, and deployment boundaries.

## Decision

- Build `apps/api` with **NestJS 12.7.6** + **@nestjs/swagger 12.2.0** on port `4000`, exposing `/api/v1/health/live`, `/api/v1/health/ready`, and `/api/docs`.
- Use explicit `@Inject(...)` decorators on NestJS constructor parameters so dependency injection works identically under both `tsc` and Vitest (`esbuild`).
- Build `apps/web` with **Next.js 16.5.3** App Router, React `19.3.1`, Tailwind CSS `4.3.5`, and shadcn/ui-style primitives on port `3000`.
- Avoid `next/font/google` in favor of a crisp system sans + monospace stack so production builds never require external internet access.
- Use Zod (`@flowforge/contracts`) to validate API responses on the client side as well as environment variables on the server side.

## Consequences

- Clear separation between client-safe and server-only code.
- Deterministic offline-capable Next.js production builds.
- Consistent sanitized error envelopes and correlation IDs across endpoints.
