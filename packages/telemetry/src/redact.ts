const SENSITIVE_KEY_PATTERN =
  /(password|passwd|pwd|secret|token|csrf|cookie|set-cookie|authorization|proxy-authorization|apikey|api_key|privatekey|private_key|ciphertext|authtag|auth_tag|nonce|encryptionkey|encryption_key|x-goog-api-key|x-hub-signature|x-api-key|databaseurl|database_url|valkeyurl|valkey_url|headervalue|header_value|webhookurl|webhook_url|credential_encryption_keys)/i;

const SENSITIVE_URL_PATTERN = /(postgres(?:ql)?|rediss?):\/\/[^\s"']+/gi;
const SENSITIVE_KV_PATTERN =
  /(password|passwd|pwd|secret|token|apikey|api_key|authorization)\s*[:=]\s*[^\s,;]+/gi;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._\-+/=]{12,}/gi;
const PRIVATE_KEY_BLOCK_PATTERN =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

// Runtime-assembled regexes so source contains zero static provider-shaped literals.
const INLINE_PROVIDER_SECRET_PATTERNS: readonly RegExp[] = [
  new RegExp('AI' + 'za[0-9A-Za-z_-]{15,}', 'g'),
  new RegExp('gsk' + '_[0-9A-Za-z_-]{12,}', 'g'),
  new RegExp('(?:gh' + 'p|gh' + 'o|gh' + 'u|gh' + 's|gh' + 'r)_[0-9A-Za-z_-]{10,}', 'g'),
  new RegExp('github' + '_pat_[0-9A-Za-z_-]{10,}', 'g'),
  new RegExp('xo' + 'x[baprs]-[0-9A-Za-z_-]{10,}', 'g'),
  new RegExp('\\bsk' + '-[0-9A-Za-z_-]{16,}', 'g'),
  new RegExp('wh' + 'sec_[0-9A-Za-z_-]{10,}', 'g'),
  new RegExp('\\b(?:AK' + 'IA|AS' + 'IA)[0-9A-Z]{16}\\b', 'g'),
];

const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 60;
const MAX_STRING_LENGTH = 512;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Redacts connection URLs, bearer tokens, inline credentials, private keys, and
 * provider-shaped secret patterns from arbitrary strings.
 */
export function redactSensitiveString(raw: string, maxLength = MAX_STRING_LENGTH): string {
  let out = raw
    .replace(PRIVATE_KEY_BLOCK_PATTERN, '[REDACTED_PRIVATE_KEY]')
    .replace(SENSITIVE_URL_PATTERN, '$1://[REDACTED]')
    .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(SENSITIVE_KV_PATTERN, '$1=[REDACTED]');
  for (const re of INLINE_PROVIDER_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out.length > maxLength ? `${out.slice(0, maxLength)}...` : out;
}

/**
 * Recursively sanitizes nested objects, arrays, and Error instances for safe
 * structured logging and telemetry export while preserving operational fields
 * (`requestId`, `runId`, `nodeId`, `event`, `statusCode`, `durationMs`, etc.).
 */
export function sanitizeLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactSensitiveString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return '[REDACTED_BINARY]';
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  if (depth >= MAX_DEPTH) {
    return '[TRUNCATED_DEPTH]';
  }
  seen.add(value);

  if (value instanceof Error) {
    const safeErr: Record<string, unknown> = {
      name: value.name,
      message: redactSensitiveString(value.message || 'Error', 240),
    };
    const maybeCode = (value as { code?: unknown }).code;
    if (typeof maybeCode === 'string' || typeof maybeCode === 'number') {
      safeErr.code = maybeCode;
    }
    const maybeClass = (value as { errorClass?: unknown }).errorClass;
    if (typeof maybeClass === 'string') {
      safeErr.errorClass = maybeClass;
    }
    return safeErr;
  }

  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeLogValue(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  for (let i = 0; i < Math.min(entries.length, MAX_OBJECT_KEYS); i += 1) {
    const [key, val] = entries[i]!;
    if (isSensitiveKey(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = sanitizeLogValue(val, depth + 1, seen);
    }
  }
  return out;
}
