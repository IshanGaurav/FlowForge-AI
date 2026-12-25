const MAX_LOGGED_PATH_LENGTH = 256;
const SENSITIVE_URL_CREDS = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[^\s/?#]+/gi;

export interface RequestPathLike {
  originalUrl?: string;
  url?: string;
  path?: string;
}

/**
 * Returns a log-safe request path stripped of query strings, fragments, and
 * any accidental embedded credentials or bearer tokens.
 */
export function getSafeRequestPath(request: RequestPathLike): string {
  const raw = request.originalUrl ?? request.url ?? request.path ?? '/';
  const withoutFragment = raw.split('#', 1)[0] ?? '/';
  const withoutQuery = withoutFragment.split('?', 1)[0] ?? '/';
  const cleaned = withoutQuery
    .replace(SENSITIVE_URL_CREDS, '$1[REDACTED]@')
    .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
    .trim();

  if (cleaned.length === 0) {
    return '/';
  }

  return cleaned.slice(0, MAX_LOGGED_PATH_LENGTH);
}
