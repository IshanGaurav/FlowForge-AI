import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const SOURCE_HOOK = path.join(REPO_ROOT, 'scripts', 'git-hooks', 'pre-commit');
const TARGET_HOOK = path.join(REPO_ROOT, '.git', 'hooks', 'pre-commit');
const FORCE = process.argv.includes('--force');

function main() {
  if (!fs.existsSync(SOURCE_HOOK)) {
    console.error(`[hooks:install] Missing source hook: ${SOURCE_HOOK}`);
    process.exit(1);
  }
  const gitHooksDir = path.dirname(TARGET_HOOK);
  if (!fs.existsSync(gitHooksDir)) {
    console.error(`[hooks:install] Missing Git hooks directory: ${gitHooksDir}`);
    process.exit(1);
  }
  if (fs.existsSync(TARGET_HOOK) && !FORCE) {
    console.error(
      '[hooks:install] Refusing to overwrite existing .git/hooks/pre-commit. Inspect and merge manually, or re-run with --force.',
    );
    process.exit(1);
  }

  fs.copyFileSync(SOURCE_HOOK, TARGET_HOOK);
  try {
    fs.chmodSync(TARGET_HOOK, 0o755);
  } catch {
    // Windows filesystems may ignore POSIX chmod bits; Git Bash respects shebang.
  }
  console.log('[hooks:install] Installed pre-commit hook at .git/hooks/pre-commit.');
}

main();
