import { ExecutionError } from './retry-policy';

export const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_PATH_LENGTH = 128;
const MAX_PATH_DEPTH = 16;
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9_-]+$/;
const SAFE_INDEX_PATTERN = /^[0-9]+$/;

export type PathSegment = string | number;

/**
 * Parses a safe dotted/bracket data path (e.g. `issue.labels[0].name`) without eval.
 * Rejects prototype-polluting keys (`__proto__`, `constructor`, `prototype`),
 * excessive nesting depth, and arbitrary expression characters.
 */
export function parseSafeDataPath(rawPath: string): PathSegment[] {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PATH_LENGTH) {
    throw new ExecutionError(
      'PERMANENT',
      'UNSAFE_DATA_PATH',
      `Data path length must be between 1 and ${MAX_PATH_LENGTH} characters.`,
    );
  }

  const segments: PathSegment[] = [];
  let cursor = 0;

  while (cursor < trimmed.length) {
    if (trimmed[cursor] === '.') {
      cursor += 1;
      if (cursor >= trimmed.length) {
        throw new ExecutionError(
          'PERMANENT',
          'UNSAFE_DATA_PATH',
          `Data path "${rawPath}" has a trailing dot.`,
        );
      }
    }

    if (trimmed[cursor] === '[') {
      const closeIdx = trimmed.indexOf(']', cursor + 1);
      if (closeIdx === -1) {
        throw new ExecutionError(
          'PERMANENT',
          'UNSAFE_DATA_PATH',
          `Data path "${rawPath}" has an unclosed bracket.`,
        );
      }
      const indexText = trimmed.slice(cursor + 1, closeIdx);
      if (!SAFE_INDEX_PATTERN.test(indexText)) {
        throw new ExecutionError(
          'PERMANENT',
          'UNSAFE_DATA_PATH',
          `Data path "${rawPath}" has invalid array index "[${indexText}]".`,
        );
      }
      segments.push(Number(indexText));
      cursor = closeIdx + 1;
      continue;
    }

    let end = cursor;
    while (end < trimmed.length && trimmed[end] !== '.' && trimmed[end] !== '[') {
      end += 1;
    }

    const seg = trimmed.slice(cursor, end);
    if (!SAFE_SEGMENT_PATTERN.test(seg)) {
      throw new ExecutionError(
        'PERMANENT',
        'UNSAFE_DATA_PATH',
        `Data path "${rawPath}" contains disallowed characters in segment "${seg}".`,
      );
    }

    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      throw new ExecutionError(
        'PERMANENT',
        'UNSAFE_DATA_PATH',
        `Data path "${rawPath}" references forbidden prototype key "${seg}".`,
      );
    }

    segments.push(seg);
    cursor = end;
  }

  if (segments.length === 0 || segments.length > MAX_PATH_DEPTH) {
    throw new ExecutionError(
      'PERMANENT',
      'UNSAFE_DATA_PATH',
      `Data path "${rawPath}" exceeds maximum nesting depth (${MAX_PATH_DEPTH}).`,
    );
  }

  return segments;
}

/**
 * Traverses an object using own-property checks only (`Object.prototype.hasOwnProperty.call`),
 * never following prototype chains.
 */
export function resolveSafeDataPath(
  root: unknown,
  rawPath: string,
): { found: boolean; value: unknown } {
  const segments = parseSafeDataPath(rawPath);
  let current: unknown = root;

  for (const segment of segments) {
    if (current === null || current === undefined) {
      return { found: false, value: undefined };
    }

    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[segment];
      continue;
    }

    if (typeof current !== 'object' || Array.isArray(current)) {
      return { found: false, value: undefined };
    }

    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new ExecutionError(
        'PERMANENT',
        'UNSAFE_DATA_PATH',
        `Forbidden key "${segment}" encountered during path resolution.`,
      );
    }

    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return { found: false, value: undefined };
    }

    current = (current as Record<string, unknown>)[segment];
  }

  return { found: true, value: current };
}

export interface DataReferenceContext {
  readonly input: Record<string, unknown>;
  readonly prev: Record<string, unknown>;
  readonly nodes: Record<string, Record<string, unknown>>;
}

/**
 * Resolves literal values or safe `$input.*`, `$prev.*`, `$nodes.*` references.
 * Any string starting with `$` must be a valid safe reference path; unknown `$`
 * expressions containing forbidden keys are rejected with a permanent error.
 */
export function resolveValueReference(rawValue: unknown, context: DataReferenceContext): unknown {
  if (typeof rawValue !== 'string' || !rawValue.startsWith('$')) {
    return rawValue;
  }

  if (rawValue === '$input') {
    return context.input;
  }
  if (rawValue === '$prev') {
    return context.prev;
  }
  if (rawValue === '$nodes') {
    return context.nodes;
  }

  const candidatePath = rawValue.slice(1);
  if (
    candidatePath.startsWith('input.') ||
    candidatePath.startsWith('prev.') ||
    candidatePath.startsWith('nodes.')
  ) {
    const resolved = resolveSafeDataPath(context, candidatePath);
    return resolved.found ? resolved.value : null;
  }

  // Validate against unsafe patterns even if not a recognized root prefix.
  if (
    candidatePath.includes('__proto__') ||
    candidatePath.includes('constructor') ||
    candidatePath.includes('prototype')
  ) {
    throw new ExecutionError(
      'PERMANENT',
      'UNSAFE_DATA_PATH',
      `Data reference "${rawValue}" contains a forbidden prototype key.`,
    );
  }

  return rawValue;
}

/**
 * Scans an arbitrary JSON-compatible value recursively to ensure no object
 * carries prototype-polluting keys.
 */
export function assertNoForbiddenKeys(value: unknown, path = 'value'): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeys(value[i], `${path}[${i}]`);
    }
    return;
  }

  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
        throw new ExecutionError(
          'PERMANENT',
          'UNSAFE_OBJECT_KEY',
          `Forbidden key "${key}" detected at "${path}".`,
        );
      }
      assertNoForbiddenKeys((value as Record<string, unknown>)[key], `${path}.${key}`);
    }
  }
}
