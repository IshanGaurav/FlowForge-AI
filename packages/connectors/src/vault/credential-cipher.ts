import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { CredentialType } from '@flowforge/contracts';

export const VAULT_ALGORITHM = 'aes-256-gcm' as const;
export const VAULT_KEY_BYTES = 32; // 256-bit key
export const VAULT_NONCE_BYTES = 12; // 96-bit nonce
export const VAULT_AUTH_TAG_BYTES = 16; // 128-bit authentication tag

export class CredentialVaultError extends Error {
  readonly code:
    | 'KEYRING_MISSING'
    | 'INVALID_KEY_CONFIG'
    | 'KEY_VERSION_NOT_FOUND'
    | 'DECRYPTION_FAILED'
    | 'INVALID_PLAINTEXT';

  constructor(
    code:
      | 'KEYRING_MISSING'
      | 'INVALID_KEY_CONFIG'
      | 'KEY_VERSION_NOT_FOUND'
      | 'DECRYPTION_FAILED'
      | 'INVALID_PLAINTEXT',
    message: string,
  ) {
    super(message);
    this.name = 'CredentialVaultError';
    this.code = code;
  }
}

export interface CredentialAadContext {
  readonly workspaceId: string;
  readonly credentialId: string;
  readonly type: CredentialType;
  readonly keyVersion: string;
}

export interface EncryptedCredentialEnvelope {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly authTag: Buffer;
  readonly keyVersion: string;
}

export interface KeyringConfig {
  readonly activeKeyVersion: string;
  readonly keys: ReadonlyMap<string, Buffer>;
}

/**
 * Parses `CREDENTIAL_ENCRYPTION_KEYS` formatted as `v1:<base64>,v2:<base64>`.
 * Strictly validates that each key decodes to exactly 32 bytes (256 bits) and
 * that `activeKeyVersion` exists in the keyring. Never includes key material in errors.
 */
export function parseCredentialKeyring(
  activeKeyVersion: string,
  rawKeys: string | undefined,
): KeyringConfig {
  const version = activeKeyVersion.trim();
  if (!version) {
    throw new CredentialVaultError(
      'INVALID_KEY_CONFIG',
      'CREDENTIAL_ENCRYPTION_KEY_VERSION must be non-empty.',
    );
  }

  const trimmed = (rawKeys ?? '').trim();
  if (!trimmed) {
    throw new CredentialVaultError(
      'KEYRING_MISSING',
      'CREDENTIAL_ENCRYPTION_KEYS is not configured. Generate a 32-byte key in environment configuration.',
    );
  }

  const keys = new Map<string, Buffer>();
  const entries = trimmed
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);

  for (const entry of entries) {
    const colonIdx = entry.indexOf(':');
    if (colonIdx <= 0 || colonIdx === entry.length - 1) {
      throw new CredentialVaultError(
        'INVALID_KEY_CONFIG',
        'Invalid CREDENTIAL_ENCRYPTION_KEYS entry format; expected version:base64key.',
      );
    }
    const keyVer = entry.slice(0, colonIdx).trim();
    const encoded = entry.slice(colonIdx + 1).trim();

    if (!/^[a-zA-Z0-9._-]{1,32}$/.test(keyVer)) {
      throw new CredentialVaultError(
        'INVALID_KEY_CONFIG',
        `Invalid key version identifier "${keyVer}".`,
      );
    }

    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.length !== VAULT_KEY_BYTES) {
      throw new CredentialVaultError(
        'INVALID_KEY_CONFIG',
        `Encryption key for version "${keyVer}" must decode to exactly 32 bytes (256 bits).`,
      );
    }
    keys.set(keyVer, decoded);
  }

  if (!keys.has(version)) {
    throw new CredentialVaultError(
      'KEY_VERSION_NOT_FOUND',
      `Active encryption key version "${version}" is missing from CREDENTIAL_ENCRYPTION_KEYS.`,
    );
  }

  return { activeKeyVersion: version, keys };
}

function buildCanonicalAad(ctx: CredentialAadContext): Buffer {
  return Buffer.from(
    JSON.stringify({
      alg: VAULT_ALGORITHM,
      workspaceId: ctx.workspaceId,
      credentialId: ctx.credentialId,
      type: ctx.type,
      keyVersion: ctx.keyVersion,
    }),
    'utf8',
  );
}

/**
 * Server-side AES-256-GCM credential vault with versioned keyring and canonical AAD binding.
 */
export class CredentialCipher {
  private readonly keyring: KeyringConfig;

  constructor(keyring: KeyringConfig) {
    this.keyring = keyring;
  }

  static fromEnv(activeKeyVersion: string, rawKeys: string | undefined): CredentialCipher {
    return new CredentialCipher(parseCredentialKeyring(activeKeyVersion, rawKeys));
  }

  get activeKeyVersion(): string {
    return this.keyring.activeKeyVersion;
  }

  hasKeyVersion(version: string): boolean {
    return this.keyring.keys.has(version);
  }

  encryptSecret(
    plaintext: Record<string, unknown>,
    ctx: Omit<CredentialAadContext, 'keyVersion'>,
  ): EncryptedCredentialEnvelope {
    const keyVersion = this.keyring.activeKeyVersion;
    const key = this.keyring.keys.get(keyVersion);
    if (!key) {
      throw new CredentialVaultError(
        'KEY_VERSION_NOT_FOUND',
        `Active key version "${keyVersion}" is not available.`,
      );
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(plaintext);
    } catch {
      throw new CredentialVaultError('INVALID_PLAINTEXT', 'Credential payload must be valid JSON.');
    }

    const nonce = randomBytes(VAULT_NONCE_BYTES);
    const aad = buildCanonicalAad({ ...ctx, keyVersion });
    const cipher = createCipheriv(VAULT_ALGORITHM, key, nonce, {
      authTagLength: VAULT_AUTH_TAG_BYTES,
    });
    cipher.setAAD(aad);

    const ciphertext = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return { ciphertext, nonce, authTag, keyVersion };
  }

  decryptSecret(
    envelope: EncryptedCredentialEnvelope,
    ctx: Omit<CredentialAadContext, 'keyVersion'>,
  ): Record<string, unknown> {
    const key = this.keyring.keys.get(envelope.keyVersion);
    if (!key) {
      throw new CredentialVaultError(
        'KEY_VERSION_NOT_FOUND',
        `Encryption key version "${envelope.keyVersion}" is not available for decryption.`,
      );
    }

    if (
      envelope.nonce.length !== VAULT_NONCE_BYTES ||
      envelope.authTag.length !== VAULT_AUTH_TAG_BYTES
    ) {
      throw new CredentialVaultError(
        'DECRYPTION_FAILED',
        'Credential envelope metadata integrity check failed.',
      );
    }

    try {
      const aad = buildCanonicalAad({ ...ctx, keyVersion: envelope.keyVersion });
      const decipher = createDecipheriv(VAULT_ALGORITHM, key, envelope.nonce, {
        authTagLength: VAULT_AUTH_TAG_BYTES,
      });
      decipher.setAAD(aad);
      decipher.setAuthTag(envelope.authTag);

      const decrypted = Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]);
      const parsed = JSON.parse(decrypted.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Decrypted secret is not a JSON object');
      }
      return parsed as Record<string, unknown>;
    } catch {
      throw new CredentialVaultError(
        'DECRYPTION_FAILED',
        'Failed to decrypt credential (key mismatch or tampered ciphertext/AAD).',
      );
    }
  }

  /**
   * Re-encrypts an existing credential envelope under the currently active key version
   * using a fresh 96-bit nonce and updated AAD keyVersion binding.
   */
  rotateEnvelope(
    envelope: EncryptedCredentialEnvelope,
    ctx: Omit<CredentialAadContext, 'keyVersion'>,
  ): EncryptedCredentialEnvelope {
    const secret = this.decryptSecret(envelope, ctx);
    return this.encryptSecret(secret, ctx);
  }
}

/**
 * Generates a fresh 256-bit base64-encoded encryption key formatted for `CREDENTIAL_ENCRYPTION_KEYS`.
 */
export function generateEncryptionKeyBase64(): string {
  return randomBytes(VAULT_KEY_BYTES).toString('base64');
}
