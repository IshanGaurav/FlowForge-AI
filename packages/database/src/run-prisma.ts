import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { loadDatabaseEnv } from './env';

loadDatabaseEnv();

const args = process.argv.slice(2);
const prismaBin = resolve(
  __dirname,
  '..',
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'prisma.cmd' : 'prisma',
);

const result = spawnSync(prismaBin, args, {
  stdio: 'inherit',
  env: process.env,
  cwd: resolve(__dirname, '..'),
  shell: process.platform === 'win32',
});

if (result.error) {
  console.error('Failed to invoke Prisma CLI:', result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 1);
