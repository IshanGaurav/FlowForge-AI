# ADR-009: Encrypted Credential Vault and Versioned Key Rotation

- **Status:** Accepted (Phase 6)
- **Date:** 2026-12-27

## Context

FlowForge AI integrates with external developer platforms (GitHub, Slack, restricted HTTP APIs) while preserving strict zero-cost operation and zero plaintext secret exposure across databases, workflow definitions, BullMQ payloads, execution events, logs, and browser clients.

## Decision

Implement a server-side encrypted credential vault in `packages/connectors` (`CredentialCipher`) backed by PostgreSQL (`credentials` table) using Node.js `crypto`:

- **Cipher:** `AES-256-GCM` with 256-bit keys loaded strictly from environment configuration (`CREDENTIAL_ENCRYPTION_KEYS` keyring + `CREDENTIAL_ENCRYPTION_KEY_VERSION`).
- **Nonce & Auth Tag:** Fresh 96-bit CSPRNG nonce (`crypto.randomBytes(12)`) and 128-bit authentication tag per encryption operation, enforced by PostgreSQL `CHECK` constraints (`octet_length(nonce) = 12`, `octet_length(auth_tag) = 16`).
- **Authenticated Additional Data (AAD):** Every envelope binds `{ workspaceId, credentialId, type, keyVersion }` so ciphertext swapped across tenants, records, or credential types fails decryption deterministically.
- **Versioned Keyring & Rotation:** Decryption selects the key matching the stored `key_version`. Owners can rotate secret values or re-encrypt existing envelopes under the active server key version without downtime or database resets.
- **Access Control:** Only workspace `OWNER` holds `credentials:manage`. `EDITOR`/`VIEWER` access only the narrow `/credentials/references` projection (`id`, `type`, `label`, `isFixture`, `revokedAt`).
- **Revocation:** Revoked credentials remain immutable in audit history and are rejected at run creation, webhook ingest, and worker JIT decryption.

```mermaid
flowchart LR
    Owner["Workspace OWNER Browser"] -->|"Write-only Secret (HTTPS/Same-Origin + CSRF)"| API["CredentialsController / Service"]
    API -->|"AES-256-GCM + 96-bit Nonce + AAD(ws,id,type,kv)"| Cipher["CredentialCipher (Env Keyring)"]
    Cipher -->|"Ciphertext + Nonce + Tag + KeyVersion"| PG["PostgreSQL credentials"]
    Worker["Worker Runtime (JIT)"] -->|"Scoped Lookup (revokedAt IS NULL)"| PG
    Worker -->|"Decrypt in Memory Only"| Cipher
```

```mermaid
sequenceDiagram
    participant Owner as OWNER
    participant API as CredentialsService
    participant Vault as CredentialCipher
    participant DB as PostgreSQL

    Owner->>API: PATCH /credentials/:id { reEncryptWithActiveKey: true }
    API->>DB: Verify OWNER membership in TX
    DB-->>API: Envelope (keyVersion = v1)
    API->>Vault: decryptSecret(v1, AAD(ws,id,type,v1))
    Vault-->>API: Plaintext secret (in memory)
    API->>Vault: encryptSecret(active=v2, AAD(ws,id,type,v2))
    Vault-->>API: New ciphertext, fresh nonce, authTag, v2
    API->>DB: Update envelope + audit log (no secret)
    API-->>Owner: Safe CredentialSummary (keyVersion = v2)
```

## Consequences

- Plaintext secrets are never returned to browsers or stored in PostgreSQL, BullMQ, workflow JSON, logs, or execution events.
- Missing or malformed master keys fail closed at runtime (`ServiceUnavailableException`).
- Losing all versions of a keyring permanently prevents decrypting envelopes encrypted under those versions.
