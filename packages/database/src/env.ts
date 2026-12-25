import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import dotenv from 'dotenv';

let loaded = false;

/**
 * Loads the repository root `.env` file if present without overriding already-set
 * environment variables (important for CI and container overrides).
 */
export function loadDatabaseEnv(): void {
  if (loaded) {
    return;
  }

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

  loaded = true;
}
