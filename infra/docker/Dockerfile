# syntax=docker/dockerfile:1.7
# FlowForge AI — Multi-stage production-oriented Dockerfile
# Pinned to exact Node.js 24.24.0-slim (Debian glibc) and pnpm 12.30.1 to match local & CI.
# All runtime stages run as non-root user `node` (uid 1000) with zero embedded secrets.

ARG NODE_IMAGE=node:24.24.0-slim
ARG PNPM_VERSION=12.30.1

FROM ${NODE_IMAGE} AS base
ENV NODE_ENV=production
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
     /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app

FROM ${NODE_IMAGE} AS pnpm-base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:${PATH}
RUN npm install -g "pnpm@${PNPM_VERSION}"
WORKDIR /app

# Stage: Copy only workspace manifests so Docker caches dependency resolution separately from src.
FROM pnpm-base AS manifests
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/tsconfig.json ./apps/api/
COPY apps/worker/package.json apps/worker/tsconfig.json ./apps/worker/
COPY apps/scheduler/package.json apps/scheduler/tsconfig.json ./apps/scheduler/
COPY apps/web/package.json apps/web/tsconfig.json ./apps/web/
COPY packages/contracts/package.json packages/contracts/tsconfig.json ./packages/contracts/
COPY packages/database/package.json packages/database/tsconfig.json ./packages/database/
COPY packages/engine/package.json packages/engine/tsconfig.json ./packages/engine/
COPY packages/agent/package.json packages/agent/tsconfig.json ./packages/agent/
COPY packages/connectors/package.json packages/connectors/tsconfig.json ./packages/connectors/
COPY packages/telemetry/package.json packages/telemetry/tsconfig.json ./packages/telemetry/
COPY packages/test-utils/package.json packages/test-utils/tsconfig.json ./packages/test-utils/

# Stage: Full dependency install & workspace compilation (packages + all 4 apps).
FROM manifests AS builder
RUN --mount=type=cache,id=flowforge-pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile
COPY packages ./packages
COPY apps ./apps
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm db:generate && pnpm run build

# Stage: Filtered production-only node_modules per runtime target (smaller attack surface & image size).
FROM manifests AS prod-deps-api
RUN --mount=type=cache,id=flowforge-pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile --prod --filter "@flowforge/api..."

FROM manifests AS prod-deps-worker
RUN --mount=type=cache,id=flowforge-pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile --prod --filter "@flowforge/worker..."

FROM manifests AS prod-deps-scheduler
RUN --mount=type=cache,id=flowforge-pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile --prod --filter "@flowforge/scheduler..."

FROM manifests AS prod-deps-web
RUN --mount=type=cache,id=flowforge-pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile --prod --filter "@flowforge/web..."

FROM manifests AS prod-deps-migrate
RUN --mount=type=cache,id=flowforge-pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile --filter "@flowforge/database"

# ==============================================================================
# Target: migrate (one-shot Prisma 7 `migrate deploy`, exits after applying SQL)
# ==============================================================================
FROM base AS migrate
COPY --from=prod-deps-migrate --chown=node:node /app/package.json /app/pnpm-workspace.yaml /app/
COPY --from=prod-deps-migrate --chown=node:node /app/node_modules /app/node_modules
COPY --from=prod-deps-migrate --chown=node:node /app/packages/database/package.json /app/packages/database/
COPY --from=prod-deps-migrate --chown=node:node /app/packages/database/node_modules /app/packages/database/node_modules
COPY --from=builder --chown=node:node /app/packages/database/prisma /app/packages/database/prisma
COPY --from=builder --chown=node:node /app/packages/database/prisma.config.ts /app/packages/database/prisma.config.ts
WORKDIR /app/packages/database
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

# ==============================================================================
# Target: api (NestJS HTTP API)
# ==============================================================================
FROM base AS api
COPY --from=prod-deps-api --chown=node:node /app/ /app/
COPY --from=builder --chown=node:node /app/packages/contracts/dist /app/packages/contracts/dist
COPY --from=builder --chown=node:node /app/packages/database/dist /app/packages/database/dist
COPY --from=builder --chown=node:node /app/packages/engine/dist /app/packages/engine/dist
COPY --from=builder --chown=node:node /app/packages/connectors/dist /app/packages/connectors/dist
COPY --from=builder --chown=node:node /app/packages/telemetry/dist /app/packages/telemetry/dist
COPY --from=builder --chown=node:node /app/packages/agent/dist /app/packages/agent/dist
COPY --from=builder --chown=node:node /app/apps/api/dist /app/apps/api/dist
ENV API_HOST=0.0.0.0
ENV API_PORT=4000
EXPOSE 4000
USER node
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/api/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/api/dist/main.js"]

# ==============================================================================
# Target: worker (BullMQ durable execution worker + bundled MCP stdio server)
# ==============================================================================
FROM base AS worker
COPY --from=prod-deps-worker --chown=node:node /app/ /app/
COPY --from=builder --chown=node:node /app/packages/contracts/dist /app/packages/contracts/dist
COPY --from=builder --chown=node:node /app/packages/database/dist /app/packages/database/dist
COPY --from=builder --chown=node:node /app/packages/engine/dist /app/packages/engine/dist
COPY --from=builder --chown=node:node /app/packages/connectors/dist /app/packages/connectors/dist
COPY --from=builder --chown=node:node /app/packages/telemetry/dist /app/packages/telemetry/dist
COPY --from=builder --chown=node:node /app/packages/agent/dist /app/packages/agent/dist
COPY --from=builder --chown=node:node /app/apps/worker/dist /app/apps/worker/dist
USER node
CMD ["node", "apps/worker/dist/main.js"]

# ==============================================================================
# Target: scheduler (outbox dispatcher, lease recovery, schedule triggers)
# ==============================================================================
FROM base AS scheduler
COPY --from=prod-deps-scheduler --chown=node:node /app/ /app/
COPY --from=builder --chown=node:node /app/packages/contracts/dist /app/packages/contracts/dist
COPY --from=builder --chown=node:node /app/packages/database/dist /app/packages/database/dist
COPY --from=builder --chown=node:node /app/packages/engine/dist /app/packages/engine/dist
COPY --from=builder --chown=node:node /app/packages/connectors/dist /app/packages/connectors/dist
COPY --from=builder --chown=node:node /app/packages/telemetry/dist /app/packages/telemetry/dist
COPY --from=builder --chown=node:node /app/packages/agent/dist /app/packages/agent/dist
COPY --from=builder --chown=node:node /app/apps/scheduler/dist /app/apps/scheduler/dist
USER node
CMD ["node", "apps/scheduler/dist/main.js"]

# ==============================================================================
# Target: web (Next.js App Router production server + runtime API/SSE proxy)
# ==============================================================================
FROM base AS web
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=prod-deps-web --chown=node:node /app/ /app/
COPY --from=builder --chown=node:node /app/packages/contracts/dist /app/packages/contracts/dist
COPY --from=builder --chown=node:node /app/apps/web/.next /app/apps/web/.next
COPY --from=builder --chown=node:node /app/apps/web/next.config.ts /app/apps/web/next.config.ts
WORKDIR /app/apps/web
EXPOSE 3000
USER node
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000", "-H", "0.0.0.0"]
