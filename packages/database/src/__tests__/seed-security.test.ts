import { describe, expect, it } from 'vitest';
import {
  assertDevSeedAllowed,
  isArgon2idHashFormat,
  UNUSABLE_PASSWORD_HASH_SENTINEL,
} from '../seed-security';

describe('development seed security guards', () => {
  it('uses a non-authenticable sentinel that is not a valid Argon2id hash', () => {
    expect(UNUSABLE_PASSWORD_HASH_SENTINEL.startsWith('!')).toBe(true);
    expect(isArgon2idHashFormat(UNUSABLE_PASSWORD_HASH_SENTINEL)).toBe(false);
    expect(UNUSABLE_PASSWORD_HASH_SENTINEL.toLowerCase()).not.toContain('password');
    expect(UNUSABLE_PASSWORD_HASH_SENTINEL).not.toContain('$argon2id$');
  });

  it('recognizes Argon2id PHC format prefix', () => {
    expect(isArgon2idHashFormat('$argon2id$v=19$m=65536,t=3,p=4$salt$hash')).toBe(true);
    expect(isArgon2idHashFormat('phase2-dev-seed-auth-not-implemented')).toBe(false);
    expect(isArgon2idHashFormat('')).toBe(false);
  });

  it('allows dev seed only in development and test environments', () => {
    expect(() => assertDevSeedAllowed({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertDevSeedAllowed({ NODE_ENV: 'test' })).not.toThrow();
  });

  it('fails closed in production, staging, or when NODE_ENV is unset', () => {
    expect(() => assertDevSeedAllowed({ NODE_ENV: 'production' })).toThrow(
      /Refusing to run development database seed/,
    );
    expect(() => assertDevSeedAllowed({ NODE_ENV: 'staging' })).toThrow(
      /Refusing to run development database seed/,
    );
    expect(() => assertDevSeedAllowed({})).toThrow(/Refusing to run development database seed/);
    expect(() => assertDevSeedAllowed({ NODE_ENV: '   ' })).toThrow(
      /Refusing to run development database seed/,
    );
  });
});
