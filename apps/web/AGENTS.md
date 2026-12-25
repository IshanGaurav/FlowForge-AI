# FlowForge AI — Frontend Agent Instructions (`apps/web`)

## Project Precedence & Architecture Rules

These rules take precedence over any auto-generated CLI reminders below:

1. Follow the approved architecture in `../../docs/FlowForge_AI_Phase_1_Specification.md`, `../../docs/architecture.md`, and `../../docs/decisions/`.
2. **Do not auto-upgrade pinned dependencies** (such as `next@16.5.3`) based on Next.js CLI `experimental.agentUpgrade` reminders without explicit user approval and compatibility review.
3. **Strict client/server boundary:** never import `@flowforge/database`, `@flowforge/telemetry`, `@flowforge/engine`, `@flowforge/agent`, `@flowforge/connectors`, `prisma`, `@prisma/client`, `bullmq`, `ioredis`, `dotenv`, or `pino` in `apps/web` (enforced by ESLint `no-restricted-imports`).
4. Maintain offline-safe system fonts, the zero-cost constraint (no paid APIs/services), and no fake workflow metrics or placeholder execution statistics.
5. Stay within the active project phase and do not auto-commit or push changes.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
