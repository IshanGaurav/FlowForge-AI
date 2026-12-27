# FlowForge AI — Threat Model (Phase 9)

This threat model summarizes FlowForge AI's trust boundaries, STRIDE threat analysis, implemented controls, and residual risks as of Phase 9. Total additional expenditure remains **INR 0**, and both live external writes (`CONNECTOR_LIVE_WRITES_ENABLED=false`) and hosted AI providers (`AI_HOSTED_PROVIDERS_ENABLED=false`, `OLLAMA_ENABLED=false`) remain disabled by default.

## 1. Trust Boundaries

```text
[Browser / Untrusted Client]
        │  HTTPS/HTTP + HttpOnly Cookie + X-CSRF-Token + Origin
        ▼
[Next.js Web (apps/web, :3000)]  ── same-origin /api/v1 proxy ──▶  [NestJS API (apps/api, :4000)]
                                                                         │
                ┌────────────────────────────────────────────────────────┼────────────────────────┐
                ▼                                                        ▼                        ▼
      [PostgreSQL 17 (:5432/5433)]                           [Valkey 8 (:6379)]        [Optional Local Monitoring]
      Authoritative state, sessions,                         BullMQ queue transport     Jaeger :4318/:16686
      encrypted vault, approvals, audit                      & atomic rate limits       Prometheus :9090
                ▲                                                        ▲              Grafana :3001 (loopback)
                └──────────────────┬─────────────────────────────────────┘
                                   ▼
                     [Scheduler] & [Worker]
                       │         │         │
                       ▼         ▼         ▼
             [Fixture/Live    [AI Agent  [Local MCP
              Connectors]      Providers] Stdio Server]
             (SSRF-pinned)    (Mock def.) (Read-only)
```

## 2. STRIDE Analysis

| Category                   | Threat / Attack Vector                                                  | Implemented Control                                                                                                                                                                 | Residual Risk / Status                                               |
| -------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **Spoofing**               | Session hijacking, CSRF login/mutation abuse, forged webhooks, trace ID | 256-bit CSPRNG opaque tokens stored as SHA-256 hashes; `HttpOnly`/`SameSite=Lax` cookies; HMAC CSRF bound to session; HMAC-SHA256 raw-body webhook checks; validated `traceparent`. | External email verification & enterprise SSO deferred (INR 0 scope). |
| **Tampering**              | Mutating published versions, approval bypass, forged proposals/digests  | DB `BEFORE UPDATE` trigger on `workflow_versions`; canonical SHA-256 `proposalDigest`; 13-point transactional authorization grant inside worker Phase 1 effect tx.                  | Compromised PostgreSQL superuser can bypass DB invariants.           |
| **Repudiation**            | Denying approval decisions, policy edits, or credential changes         | Append-only `audit_events` (`OWNER`-only view), immutable `approvals` decision history (`INVALIDATED` preserves original decision), monotonic `execution_events` sequence.          | No external WORM log shipping in zero-cost local deployment.         |
| **Information Disclosure** | Cross-tenant leakage, secret leaks in logs/traces/metrics, vault theft  | Composite tenant FKs; `WorkspacePermissionGuard` default-deny; AES-256-GCM vault with AAD & versioned keys; recursive `redact.ts` + `sanitizeSpanAttributes`; bounded `/metrics`.   | `prom-client@15.1.3` deprecation warning tracked for future upgrade. |
| **Denial of Service**      | Brute-force auth, cron DoS, unbounded AI quotas, metrics cardinality    | Valkey atomic rate limits (fail-closed `503`); Argon2id concurrency cap; bounded 5-field UTC cron parser; atomic PostgreSQL hourly AI quotas; fixed 14-route Prometheus label set.  | Single-node Valkey/PostgreSQL in local Docker Compose.               |
| **Elevation of Privilege** | Prompt injection invoking write tools, VIEWER/EDITOR approving actions  | Untrusted data delimiters; read-only MCP stdio tool allowlist; strict RBAC (`FOR SHARE` lock during approval decision); `LIVE_WRITE_APPROVAL_REQUIRED` policy gate.                 | Real hosted LLM prompt-injection resilience not live-tested.         |

## 3. Monitoring & Telemetry Specific Threats

- **Unauthenticated & proxied metrics scraping:** Next.js blocks `/api/v1/metrics` (`403`). Direct API/worker/scheduler scrapes run through `authorizeMetricsScrapeRequest()`, which rejects browser/cookie/forwarding headers (`Origin`, `Referer`, `Cookie`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `X-Forwarded-Host`, `Sec-Fetch-Site`, `Sec-Fetch-Mode`) with `403`, restricts `Host` and remote IPs, and **requires `Authorization: Bearer <METRICS_SCRAPE_TOKEN>`** on any non-loopback bind/caller or production mode (failing closed with `403` if unset, `401` if invalid). Docker Prometheus uses a gitignored `credentials_file` secret mount.
- **Cross-tenant observability leakage:** `/api/v1/workspaces/:wid/observability/summary` enforces `workflows:read` and queries strictly by `workspaceId`; global hourly AI quota counters are intentionally excluded from workspace-scoped responses.
- **Secret leakage via logs/traces/audit:** `packages/telemetry/src/redact.ts` recursively strips sensitive keys and redacts runtime-assembled provider token regexes, Bearer headers, URL query secrets, and private keys across Pino logs, serialized errors, OTel span attributes, and `AuditService` metadata (write and read).
- **Default Grafana credentials:** `docker-compose.yml` requires `GRAFANA_ADMIN_PASSWORD` explicitly with no fallback default, disables anonymous access, disables sign-up, and binds to `127.0.0.1:3001`.
- **Trace header spoofing:** `parseValidTraceparent()` rejects malformed or all-zero IDs; `traceparent` never influences auth, RBAC, workspace selection, or idempotency.

## 4. Safe Defaults

- `CONNECTOR_LIVE_WRITES_ENABLED=false`
- `AI_HOSTED_PROVIDERS_ENABLED=false`
- `OLLAMA_ENABLED=false`
- `OTEL_ENABLED=false`
- `WORKER_METRICS_PORT=0`, `SCHEDULER_METRICS_PORT=0`
- Secret scanning enforced via `pnpm security:secrets` (Gitleaks `v8.30.1`) including staged Git index inspection.
