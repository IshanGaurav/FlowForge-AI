import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';

export class FakeClock {
  private currentMs: number;

  constructor(initial: Date | string | number = '2026-12-25T00:00:00.000Z') {
    this.currentMs = typeof initial === 'number' ? initial : new Date(initial).getTime();
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  advanceBy(ms: number): Date {
    this.currentMs += ms;
    return this.now();
  }
}

export function createTestSlug(prefix = 'ff-test'): string {
  const token = randomUUID().replace(/-/g, '').slice(0, 12);
  return `${prefix}-${token}`.toLowerCase();
}

export function createTestEmail(prefix = 'ff-test'): string {
  const token = randomUUID().replace(/-/g, '').slice(0, 12);
  return `${prefix}-${token}@example.invalid`.toLowerCase();
}

export async function withEnvOverrides<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

export function loadWorkspaceEnv(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '..', '..', '.env'),
    resolve(__dirname, '..', '..', '..', '.env'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      dotenv.config({ path: candidate, override: false, quiet: true });
      break;
    }
  }
}
