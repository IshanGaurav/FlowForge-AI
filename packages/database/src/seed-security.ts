/**
 * Non-authenticable password hash sentinel for development seed accounts.
 * - Starts with `!` (POSIX locked-account convention), NOT an Argon2id PHC string (`$argon2id$`).
 * - Phase 3 authentication MUST reject any stored hash that does not satisfy valid Argon2id PHC
 *   format before invoking password verification.
 */
export const UNUSABLE_PASSWORD_HASH_SENTINEL = '!LOCKED_DEV_SEED_NON_AUTHENTICABLE_ACCOUNT!';

const ALLOWED_DEV_SEED_ENVIRONMENTS = new Set(['development', 'test']);

/**
 * Ensures the development database seed can only execute in `development` or `test`.
 * Fails closed when `NODE_ENV` is unset, `production`, or any other environment name.
 */
export function assertDevSeedAllowed(
  rawEnv: Record<string, string | undefined> = process.env,
): void {
  const nodeEnv = rawEnv.NODE_ENV?.trim().toLowerCase();
  if (!nodeEnv || !ALLOWED_DEV_SEED_ENVIRONMENTS.has(nodeEnv)) {
    throw new Error(
      `Refusing to run development database seed outside development/test (NODE_ENV="${rawEnv.NODE_ENV ?? ''}").`,
    );
  }
}

/**
 * Checks whether a stored password hash starts with the Argon2id PHC prefix.
 * Development seed sentinels must always return false.
 */
export function isArgon2idHashFormat(hash: string): boolean {
  return hash.startsWith('$argon2id$');
}
