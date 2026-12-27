import { redactSensitiveString } from './redact';

/**
 * Produces a safe, sanitized diagnostic string stripped of connection URLs,
 * Bearer tokens, inline credentials, private keys, and provider-shaped secrets.
 */
export function sanitizeErrorMessage(error: unknown, fallback = 'Unexpected error'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback;

  const trimmed = raw.trim();
  if (!trimmed) {
    return fallback;
  }

  return redactSensitiveString(trimmed, 240);
}
