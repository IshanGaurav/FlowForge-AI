import { describe, expect, it } from 'vitest';
import {
  CredentialCipher,
  CredentialVaultError,
  generateEncryptionKeyBase64,
} from '../vault/credential-cipher';

const BASE_CTX = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  credentialId: '22222222-2222-4222-8222-222222222222',
  type: 'GITHUB_TOKEN' as const,
};

describe('CredentialCipher AES-256-GCM vault (unit)', () => {
  it('round-trips secrets with distinct 96-bit nonces per encryption', () => {
    const keyV1 = generateEncryptionKeyBase64();
    const cipher = CredentialCipher.fromEnv('v1', `v1:${keyV1}`);

    const secret = { token: 'flowforge-test-placeholder-not-a-real-key' };
    const e1 = cipher.encryptSecret(secret, BASE_CTX);
    const e2 = cipher.encryptSecret(secret, BASE_CTX);

    expect(e1.nonce.length).toBe(12);
    expect(e1.authTag.length).toBe(16);
    expect(e1.keyVersion).toBe('v1');
    expect(e1.nonce.equals(e2.nonce)).toBe(false);
    expect(e1.ciphertext.equals(e2.ciphertext)).toBe(false);
    expect(cipher.decryptSecret(e1, BASE_CTX)).toEqual(secret);
    expect(cipher.decryptSecret(e2, BASE_CTX)).toEqual(secret);
  });

  it('rejects tampered ciphertext, tampered authTag, and wrong AAD context', () => {
    const keyV1 = generateEncryptionKeyBase64();
    const cipher = CredentialCipher.fromEnv('v1', `v1:${keyV1}`);
    const env = cipher.encryptSecret({ token: 'secret-value-1234' }, BASE_CTX);

    const badCt = Buffer.from(env.ciphertext);
    badCt[0] = badCt[0]! ^ 0xff;
    expect(() => cipher.decryptSecret({ ...env, ciphertext: badCt }, BASE_CTX)).toThrow(
      CredentialVaultError,
    );

    const badTag = Buffer.from(env.authTag);
    badTag[0] = badTag[0]! ^ 0xff;
    expect(() => cipher.decryptSecret({ ...env, authTag: badTag }, BASE_CTX)).toThrow(
      CredentialVaultError,
    );

    expect(() =>
      cipher.decryptSecret(env, {
        ...BASE_CTX,
        workspaceId: '99999999-9999-4999-8999-999999999999',
      }),
    ).toThrow(CredentialVaultError);

    expect(() =>
      cipher.decryptSecret(env, {
        ...BASE_CTX,
        credentialId: '88888888-8888-4888-8888-888888888888',
      }),
    ).toThrow(CredentialVaultError);

    expect(() =>
      cipher.decryptSecret(env, {
        ...BASE_CTX,
        type: 'SLACK_BOT_TOKEN',
      }),
    ).toThrow(CredentialVaultError);
  });

  it('supports versioned keyring decryption and key rotation without exposing keys', () => {
    const k1 = generateEncryptionKeyBase64();
    const k2 = generateEncryptionKeyBase64();
    const v1Cipher = CredentialCipher.fromEnv('v1', `v1:${k1}`);
    const envV1 = v1Cipher.encryptSecret({ token: 'rotatable-secret' }, BASE_CTX);

    const v2Cipher = CredentialCipher.fromEnv('v2', `v1:${k1},v2:${k2}`);
    expect(v2Cipher.decryptSecret(envV1, BASE_CTX)).toEqual({ token: 'rotatable-secret' });

    const envV2 = v2Cipher.rotateEnvelope(envV1, BASE_CTX);
    expect(envV2.keyVersion).toBe('v2');
    expect(envV2.nonce.equals(envV1.nonce)).toBe(false);

    // Dropping v1 still decrypts rotated v2 envelope, but fails old v1 envelope cleanly.
    const v2Only = CredentialCipher.fromEnv('v2', `v2:${k2}`);
    expect(v2Only.decryptSecret(envV2, BASE_CTX)).toEqual({ token: 'rotatable-secret' });
    expect(() => v2Only.decryptSecret(envV1, BASE_CTX)).toThrow(CredentialVaultError);
  });

  it('fails closed when keyring is missing, wrong length, or active version absent', () => {
    expect(() => CredentialCipher.fromEnv('v1', '')).toThrow(CredentialVaultError);
    expect(() => CredentialCipher.fromEnv('v1', 'v1:c2hvcnQ=')).toThrow(CredentialVaultError);
    expect(() => CredentialCipher.fromEnv('v2', `v1:${generateEncryptionKeyBase64()}`)).toThrow(
      CredentialVaultError,
    );
  });
});
