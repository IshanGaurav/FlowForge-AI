import { createHash } from 'node:crypto';

/**
 * Produces a deterministic JSON string with recursively sorted object keys
 * so semantically identical workflow definitions always yield the same SHA-256 digest.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const entryValue = record[key];
    if (entryValue !== undefined) {
      entries.push(`${JSON.stringify(key)}:${canonicalizeJson(entryValue)}`);
    }
  }
  return `{${entries.join(',')}}`;
}

export function computeWorkflowDigest(definition: unknown): string {
  const canonical = canonicalizeJson(definition);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
