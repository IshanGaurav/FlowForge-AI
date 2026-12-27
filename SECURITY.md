# Security Policy

## Project Scope & Support Status

FlowForge AI is an open-source, self-hostable engineering-operations automation platform maintained as a portfolio project. No commercial SLA or hosted multi-tenant SaaS service is operated.

Supported code resides on the `main` branch (current release candidate baseline: `v1.0.0`).

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public issue containing exploit details, credentials, or sensitive payloads.

Instead, report it privately using GitHub's built-in **Private Vulnerability Reporting** ("Security" tab -> "Report a vulnerability" on `IshanGaurav/FlowForge-AI`), or contact the repository owner privately through their GitHub profile without attaching real credentials.

Include in your report:

- Affected component or file path
- Minimal reproduction steps using synthetic/fixture data
- Potential security impact
- Suggested remediation (if available)

## Security Architecture Highlights

- **Authentication & Sessions:** Argon2id password hashing (`@node-rs/argon2`), 256-bit CSPRNG opaque session tokens stored SHA-256 hashed in PostgreSQL, `HttpOnly` / `SameSite=Lax` cookies, mandatory `Secure` flag in `NODE_ENV=production`, CSRF HMAC tokens bound to `(CSRF_SECRET, sessionId, sessionTokenHash)`, Origin/Referer checks, and fail-closed Valkey rate limiting.
- **Multi-Tenancy & RBAC:** Default-deny `WorkspacePermissionGuard` (`OWNER`, `EDITOR`, `APPROVER`, `VIEWER`) backed by composite PostgreSQL tenant foreign keys across workspace-scoped tables.
- **Credential Vault:** AES-256-GCM encryption with unique 96-bit nonces, 128-bit auth tags, versioned master keys (`CREDENTIAL_ENCRYPTION_KEYS`), and AAD bound to `(workspaceId, credentialId, type, keyVersion)`. Plaintext secrets are never returned via the API or rendered in UI/logs.
- **SSRF & Outbound Controls:** DNS-pinned outbound transport validating resolved IPs, rejecting loopback/private/link-local/metadata ranges, disabling arbitrary redirects, and gating live external writes behind `CONNECTOR_LIVE_WRITES_ENABLED=false` (default) and exact-action human approval.
- **Webhook Verification:** Raw-body HMAC-SHA256 verification (`X-Hub-Signature-256`) using `crypto.timingSafeEqual` with scoped delivery deduplication and fail-closed rate limiting.
- **Runtime API Proxy:** `apps/web/src/app/api/v1/[...path]/route.ts` enforces pinned upstream origin, path traversal and double-encoding checks, raw/encoded `/api/v1/metrics` denial (`403`), untrusted forwarding-header stripping, `1 MiB` body cap (`413`), and `30 s` upstream timeout (`504`).
- **AI & MCP Safety:** Hosted AI providers (`AI_HOSTED_PROVIDERS_ENABLED=false`) and Ollama (`OLLAMA_ENABLED=false`) are disabled by default; untrusted issue/tool text is isolated from system policy; MCP stdio tools are allowlisted and read-only; atomic PostgreSQL quotas enforce hard request/token caps without paid fallback.
- **Secret Scanning & Redaction:** Recursive redaction across Pino logs, serialized errors, and OpenTelemetry span attributes. Permanent CI and local secret scanning via digest-pinned **Gitleaks v8.30.1** (`pnpm security:secrets`), including staged Git index scanning.

## Secret Management & Safe Defaults

- Never commit `.env`, `.env.isolated`, `.env.deploy`, private keys, certificates, API tokens, or `.metrics_scrape_token*`.
- Copy `.env.example` for local development or use `node scripts/generate-deploy-env.mjs` for isolated container stacks.
- If a real credential is ever accidentally committed or logged, **rotate/revoke it immediately** before rewriting or cleaning up references. See [docs/security-and-secret-management.md](docs/security-and-secret-management.md).

## Known Security Transparency & Residual Risks

- Container images (`infra/docker/Dockerfile`) remove unused base-image `npm`, `npx`, and `corepack`, achieving **0 fixable vulnerabilities** across all 5 targets under Trivy `0.62.0`.
- Upstream Debian `12.15` OS layers still contain **11 `HIGH` and 1 `CRITICAL` (`zlib1g` `CVE-2023-45853`, `will_not_fix`)** unfixed advisories (none invoked by FlowForge runtime code). See [docs/phase-10-verification.md](docs/phase-10-verification.md).
- A historical synthetic test fixture flagged by GitHub Secret Scanning during Phase 7 was replaced and narrowly allowlisted in `.gitleaksignore`; live secret scanning remains enforced on all working-tree, staged-index, and new commit content.
