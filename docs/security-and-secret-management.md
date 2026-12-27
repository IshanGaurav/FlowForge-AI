# Security and Secret Management Guide

FlowForge AI enforces strict zero-plaintext secret handling across local development, automated tests, CI/CD, PostgreSQL storage, Redis/Valkey queues, frontend clients, and optional external AI providers.

See also:

- [ADR-009: Encrypted Credential Vault and Versioned Key Rotation](./decisions/ADR-009-credential-vault-and-key-rotation.md)
- [ADR-012: Multi-Provider LLM Abstraction & Zero-Cost Policy](./decisions/ADR-012-llm-provider-abstraction-and-zero-cost-policy.md)
- [ADR-014: MCP Trust Boundaries and Agent Security](./decisions/ADR-014-mcp-trust-boundaries-and-agent-security.md)

---

## 1. Safe Credential Storage Policy

| Environment              | Allowed Secret Storage                                                                                                                 | Prohibited Storage                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Local development        | Ignored `.env` file (`chmod 600` on Linux/WSL) or encrypted workspace vault                                                            | Source files, test fixtures, workflow JSON, `README`/docs, browser `localStorage` |
| Automated tests          | Runtime-generated random bytes or explicit non-secret placeholders (e.g. `flowforge-test-placeholder-not-a-real-key`)                  | Hardcoded provider-shaped strings, real developer tokens                          |
| GitHub Actions CI        | Disposable per-run keys generated via `openssl rand -base64 32` + `::add-mask::`, or GitHub Actions Encrypted Secrets if ever required | Checked-in env files, plaintext workflow YAML values, printed debug env dumps     |
| Production / Self-hosted | Platform secret manager or injected runtime env vars + AES-256-GCM encrypted vault in PostgreSQL                                       | Database plaintext columns, Docker image layers, `NEXT_PUBLIC_*` variables        |

---

## 2. `.env` vs `.env.example` and `.gitignore`

- **`.env.example`** is committed to Git and contains **only** safe placeholders and explicitly marked local-only Docker Compose defaults (`flowforge_dev_only`, empty `CREDENTIAL_ENCRYPTION_KEYS=`, `AI_HOSTED_PROVIDERS_ENABLED=false`, `OLLAMA_ENABLED=false`).
- **`.env`** and **`.env.*`** (except `.env.example`) are ignored by `.gitignore`. Never run `git add -f .env`.
- **Private keys and certificates** (`*.pem`, `*.key`, `*.crt`, `*.p12`, `*.pfx`) are ignored by `.gitignore`.
- **Generated evaluation & test artifacts** (`packages/agent/eval-reports/`, `test-results/`, `playwright-report/`, `coverage/`) are ignored by `.gitignore`.
- **Frontend variables (`NEXT_PUBLIC_*`)**: Only the non-sensitive API origin (`NEXT_PUBLIC_API_BASE_URL`) is exposed to the browser bundle. Server credentials, `CSRF_SECRET`, `DATABASE_URL`, `CREDENTIAL_ENCRYPTION_KEYS`, and LLM API keys must **never** use the `NEXT_PUBLIC_` prefix.

---

## 3. GitHub Actions Encrypted Secrets & Disposable CI Keys

CI workflows (`.github/workflows/ci.yml`) require **zero** personal API keys or paid cloud accounts:

- Each `integration-and-build` and `e2e` job generates a disposable 256-bit `CREDENTIAL_ENCRYPTION_KEYS` entry at runtime using `openssl rand -base64 32` and immediately masks it with `::add-mask::`.
- If a future optional workflow needs a real external secret, store it strictly in **GitHub Repository Settings → Secrets and variables → Actions**, reference it via `${{ secrets.NAME }}`, never echo it, and scope permissions to least privilege.

---

## 4. Encrypted Credential Vault Architecture

All workspace external credentials (GitHub tokens/App keys, webhook secrets, Slack tokens/webhooks, HTTP bearer/API keys, and optional Gemini/Groq API keys) are stored in PostgreSQL using `CredentialCipher` (`packages/connectors/src/vault/credential-cipher.ts`):

- **Algorithm:** `AES-256-GCM` via Node.js `crypto` (no custom cryptography).
- **Nonce:** Fresh cryptographically random 96-bit (`12`-byte) nonce per encryption, enforced by PostgreSQL `CHECK` constraint.
- **Auth Tag:** 128-bit (`16`-byte) authentication tag, enforced by PostgreSQL `CHECK` constraint.
- **Additional Authenticated Data (AAD):** Binds `{ workspaceId, credentialId, type, keyVersion }` to the ciphertext so rows copied across workspaces, records, or credential types fail decryption deterministically.
- **Write-only API:** Only workspace `OWNER` (`credentials:manage`) can create, update, rotate, test, or revoke credentials. Decrypted values are **never** returned to any browser client, including `OWNER`.
- **JIT Worker Decryption:** Secrets are decrypted in server/worker memory immediately before an authorized outbound call and never written to workflow snapshots, BullMQ payloads, execution events, audit logs, or agent prompts.

---

## 5. Master Encryption Key Storage & Encrypted Backups

- `CREDENTIAL_ENCRYPTION_KEYS` accepts a comma-separated versioned keyring (`v1:<base64-32-bytes>,v2:<base64-32-bytes>`), with `CREDENTIAL_ENCRYPTION_KEY_VERSION` selecting the active version for new writes.
- Generate a local development key without committing or logging it:
  ```bash
  node -e "console.log('v1:' + require('crypto').randomBytes(32).toString('base64'))"
  ```
- **Never** store the master encryption key inside PostgreSQL or Git.
- **Backup policy:** Database backups contain only ciphertext. Back up the master keyring **separately** in an encrypted password manager or offline encrypted archive (e.g., age/GPG-encrypted file stored outside the database host). Verify backup restoration in an isolated environment periodically. Losing all key versions referenced by stored rows permanently prevents decrypting those credentials.

---

## 6. Credential Rotation and Revocation

1. **Rotate a provider secret value (e.g., leaked or expiring token):**
   - Generate the new key/token in the provider console.
   - Use **Credentials → Rotate** (`PATCH /api/v1/workspaces/:wid/credentials/:id` with the new write-only `secret` payload).
   - Revoke the old token in the provider console.
2. **Rotate the vault master encryption key (`v1` → `v2`):**
   - Generate a new 32-byte key and append it to `CREDENTIAL_ENCRYPTION_KEYS=v1:<old>,v2:<new>`.
   - Switch `CREDENTIAL_ENCRYPTION_KEY_VERSION=v2` and restart API/worker services.
   - Re-encrypt existing records via `PATCH /api/v1/workspaces/:wid/credentials/:id` with `{ "reEncryptWithActiveKey": true }` (decodes with recorded `key_version`, re-encrypts with fresh nonce under `v2`).
   - Only remove `v1` from `CREDENTIAL_ENCRYPTION_KEYS` once zero active database rows reference `key_version = 'v1'`.
3. **Revoke a credential immediately:**
   - Call `DELETE /api/v1/workspaces/:wid/credentials/:id` (or click **Revoke** in the UI).
   - Revoked records are retained for audit history and blocked from run creation, webhook verification, and worker JIT decryption.

---

## 7. Secret Leak Incident Response Runbook

If a real or potentially real secret is exposed in code, logs, screenshots, or chat:

1. **Do NOT test the secret against a live provider.** Treat any credential of uncertain origin as compromised.
2. **Revoke immediately** in the upstream provider dashboard (Google AI Studio / GCP, Groq, GitHub, Slack, etc.) and generate a replacement if still needed.
3. **Assess blast radius:** Check provider usage logs, billing/quota dashboards, and FlowForge execution/audit logs for unauthorized access.
4. **Rotate dependent secrets:** Update the FlowForge credential vault entry, and if session/DB/master keys were exposed, rotate `CSRF_SECRET`, database password, and `CREDENTIAL_ENCRYPTION_KEYS` (re-encrypting vault rows and invalidating active sessions).
5. **Remediate the repository safely:**
   - Remove the secret from current working files and replace with non-secret placeholders or environment references.
   - Run `pnpm security:secrets` to verify zero working-tree findings.
   - Do **not** blindly rewrite public Git history or force-push without explicit owner coordination and backup; revoking the credential is the primary security boundary.
6. **Handle GitHub Secret Scanning alerts accurately:**
   - Never disable GitHub Secret Scanning or push protection.
   - Only resolve an alert as _Revoked_ after rotating/revoking a real key, or as _Used in tests / False positive_ after confirming offline that the value is strictly synthetic.

---

## 8. Pre-Commit & CI Secret Verification

FlowForge AI runs a permanent, zero-cost, offline secret-scanning gate locally and in GitHub Actions:

```bash
pnpm security:secrets
```

This script (`scripts/check-secrets.mjs`) performs four sequential checks with **fail-closed** behavior, `100%` redaction (`--redact=100` + structured redacted JSON diagnostics printing only `file`, `line`, `ruleId`, `entropy`, `commit`, and `fingerprint`), and strict `v8.30.1` version validation in both local CLI and digest-pinned Docker execution modes:

1. **Fast regex check** across **both tracked and untracked non-ignored** working-tree files plus actual staged Git index blobs (`git show :<path>`) for high-confidence provider token patterns and vault master-key assignments (redacted output only).
2. **Gitleaks `v8.30.1` working-tree scan** (pinned by version and Docker digest `sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f`) covering **both tracked and untracked non-ignored** files (strictly respecting `.gitignore`) and executed **without** `.gitleaksignore`, catching secret-shaped literals in newly added files **before** they are staged or committed.
3. **Gitleaks `v8.30.1` staged Git index scan** extracting the actual staged index blob bytes (`git show :<path>`) and scanning them with the full `.gitleaks.toml` ruleset **without** `.gitleaksignore`, catching secrets present in the Git index even if removed from the working tree.
4. **Gitleaks `v8.30.1` full Git history scan** (`fetch-depth: 0` in CI) using `.gitleaks.toml` (default rules + custom Groq & vault-key rules) and a narrowly scoped `.gitleaksignore` containing **only** exact audited historical synthetic test fixtures and confirmed prose false positives.

If a local `gitleaks` binary is installed with a version other than `8.30.1`, it is rejected with a warning and the script falls back to the digest-pinned Docker image (or fails closed if unavailable).

### Optional Local Pre-Commit Hook & Fail-Closed Commit Procedure

Install the optional local pre-commit hook (never overwrites an existing `.git/hooks/pre-commit` unless `--force` is passed):

```bash
pnpm hooks:install
```

Alternatively, enforce a fail-closed commit manually before every commit:

- **Windows PowerShell:**
  ```powershell
  git add <files>; pnpm security:secrets; if ($LASTEXITCODE -eq 0) { git commit -m "<message>" }
  ```
- **Linux / macOS (Bash):**
  ```bash
  git add <files> && pnpm security:secrets && git commit -m "<message>"
  ```

**Safe test-fixture authoring rules:**

- Use obviously non-secret placeholders like `flowforge-test-placeholder-not-a-real-key` for vault, encryption, and API tests.
- When a unit or integration test specifically verifies redaction regexes against provider-shaped prefixes, assemble the synthetic string dynamically at runtime (e.g., splitting the prefix with `['...', '...'].join('')`) so static scanners never see hardcoded credentials while redaction assertions remain strict.
- Never add entire source or test directories (`apps/`, `packages/`, `__tests__/`, `e2e/`) to `.gitleaks.toml` allowlists.

---

## 9. Safely Configuring Optional Gemini & Groq Providers (Zero-Cost Policy)

Both hosted providers remain **disabled by default** (`AI_HOSTED_PROVIDERS_ENABLED=false`) so FlowForge AI operates at **INR 0** with zero external API dependencies:

1. **No subscription credit assumption:** Consumer subscriptions (e.g., Google AI Pro / Gemini Advanced) do **not** include Gemini API credits. Verify current free-tier terms in official provider documentation before creating any key.
2. **Data-privacy notice:** Google Gemini Free Tier inputs and outputs may be used for model improvement outside the EEA/UK/CH. Never send confidential repositories, credentials, or production customer data to hosted free-tier endpoints.
3. **Double opt-in gate:**
   - Server operator must explicitly set `AI_HOSTED_PROVIDERS_ENABLED=true` in local `.env` (never in committed files).
   - Workspace `OWNER` must explicitly opt in via workspace AI policy (`allowHostedProviders: true`).
4. **Encrypted vault storage only:** Store optional Gemini or Groq keys via **Credentials → Add Credential** (`GEMINI_API_KEY` or `GROQ_API_KEY`). Never paste API keys into workflow JSON, prompt instructions, run inputs, or `.env.example`.
5. **No silent mock fallback:** If a hosted provider errors or is rate-limited, FlowForge AI fails explicitly or uses a configured approved real fallback — it never silently substitutes deterministic `mock` output.
