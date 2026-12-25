const SENSITIVE_URL_PATTERN = /(postgres(?:ql)?|rediss?):\/\/[^\s"']+/gi;
const SENSITIVE_KV_PATTERN =
  /(password|passwd|pwd|secret|token|apikey|api_key)\s*[:=]\s*[^\s,;]+/gi;

/**
 * Produces a safe, sanitized diagnostic string stripped of connection URLs and credentials.
 */
export function sanitizeErrorMessage(error: unknown, fallback = 'Unexpected error'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback;

  const trimmed = raw.trim();
  if (!trimmed) {
    return fallback;
  }

  return trimmed
    .replace(SENSITIVE_URL_PATTERN, '$1://[REDACTED]')
    .replace(SENSITIVE_KV_PATTERN, '$1=[REDACTED]')
    .slice(0, 240);
}
