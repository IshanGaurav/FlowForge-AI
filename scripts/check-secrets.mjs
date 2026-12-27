import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GITLEAKS_VERSION = '8.30.1';
const GITLEAKS_DOCKER_IMAGE =
  'zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f';

const REPO_ROOT = process.cwd();
const CONFIG_PATH = path.join(REPO_ROOT, '.gitleaks.toml');
const IGNORE_PATH = path.join(REPO_ROOT, '.gitleaksignore');

const FAST_PATTERNS = [
  { id: 'google-api-key', re: /AIza[0-9A-Za-z_-]{15,}/g },
  { id: 'groq-api-key', re: /gsk_[0-9A-Za-z_-]{12,}/g },
  {
    id: 'github-token',
    re: /(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z_-]{10,}|github_pat_[0-9A-Za-z_-]{10,}/g,
  },
  { id: 'slack-token', re: /xox[baprs]-[0-9A-Za-z_-]{10,}/g },
  { id: 'openai-style-key', re: /\bsk-[0-9A-Za-z_-]{16,}/g },
  { id: 'webhook-whsec', re: /whsec_[0-9A-Za-z_-]{10,}/g },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    id: 'private-key-block',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{20,}/g,
  },
  {
    id: 'vault-master-key-assignment',
    re: /CREDENTIAL_ENCRYPTION_KEYS\s*=\s*v\d+:[A-Za-z0-9+/=]{32,}/g,
  },
];

function toDockerPath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function extractSemver(output) {
  const match = /\bv?(\d+\.\d+\.\d+)\b/.exec(String(output ?? ''));
  return match ? match[1] : null;
}

function collectTrackedFiles() {
  return execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .filter(Boolean);
}

function collectUntrackedFiles() {
  return execFileSync(
    'git',
    ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    },
  )
    .split(/\r?\n/)
    .filter(Boolean);
}

function collectWorkingTreeFiles() {
  const tracked = collectTrackedFiles();
  const untracked = collectUntrackedFiles();
  const files = Array.from(new Set([...tracked, ...untracked])).sort();
  return { files, trackedCount: tracked.length, untrackedCount: untracked.length };
}

function collectStagedFiles() {
  return execFileSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '--diff-filter=ACMR'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    },
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

function readStagedBlob(relPath) {
  return execFileSync('git', ['show', `:${relPath}`], {
    cwd: REPO_ROOT,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function scanTextForFastPatterns(label, content) {
  const findings = [];
  if (content.includes('\u0000')) {
    return findings;
  }
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const rule of FAST_PATTERNS) {
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(lines[i])) !== null) {
        findings.push({
          file: label,
          line: i + 1,
          rule: rule.id,
          length: match[0].length,
        });
      }
    }
  }
  const pemRe = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{20,}/g;
  let pemMatch;
  while ((pemMatch = pemRe.exec(content)) !== null) {
    const lineNumber = content.slice(0, pemMatch.index).split(/\r?\n/).length;
    findings.push({
      file: label,
      line: lineNumber,
      rule: 'private-key-block-multiline',
      length: pemMatch[0].length,
    });
  }
  return findings;
}

function runFastRegexScan(trackedFiles, stagedFiles) {
  const findings = [];
  for (const relPath of trackedFiles) {
    if (relPath === 'pnpm-lock.yaml' || relPath === '.gitleaksignore') {
      continue;
    }
    const absPath = path.join(REPO_ROOT, relPath);
    if (!fs.existsSync(absPath)) {
      continue;
    }
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
      continue;
    }
    findings.push(...scanTextForFastPatterns(relPath, fs.readFileSync(absPath, 'utf8')));
  }
  for (const relPath of stagedFiles) {
    if (relPath === 'pnpm-lock.yaml' || relPath === '.gitleaksignore') {
      continue;
    }
    const buf = readStagedBlob(relPath);
    if (buf.length > 2 * 1024 * 1024) {
      continue;
    }
    findings.push(...scanTextForFastPatterns(`[staged] ${relPath}`, buf.toString('utf8')));
  }
  return findings;
}

function detectScannerBackend() {
  const local = spawnSync('gitleaks', ['version'], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (local.status === 0) {
    const parsed = extractSemver(`${local.stdout ?? ''}\n${local.stderr ?? ''}`);
    if (parsed === GITLEAKS_VERSION) {
      return { type: 'local', version: `v${GITLEAKS_VERSION} (local pinned)` };
    }
    console.warn(
      `[secret-scan] WARNING: Local gitleaks version "${parsed ?? 'unknown'}" does not match pinned v${GITLEAKS_VERSION}; ignoring local binary and checking digest-pinned Docker image...`,
    );
  }

  if (!GITLEAKS_DOCKER_IMAGE.includes(`:v${GITLEAKS_VERSION}@sha256:`)) {
    console.error(
      `[secret-scan] FAILED: Configured Docker image is not digest-pinned to v${GITLEAKS_VERSION}.`,
    );
    return null;
  }

  const docker = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (docker.status !== 0) {
    return null;
  }

  const imgVersion = spawnSync('docker', ['run', '--rm', GITLEAKS_DOCKER_IMAGE, 'version'], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (imgVersion.status !== 0) {
    console.error(`[secret-scan] FAILED: Unable to verify pinned Docker Gitleaks version.`);
    return null;
  }
  const dockerParsed = extractSemver(`${imgVersion.stdout ?? ''}\n${imgVersion.stderr ?? ''}`);
  if (dockerParsed !== GITLEAKS_VERSION) {
    console.error(
      `[secret-scan] FAILED: Docker Gitleaks version "${dockerParsed ?? 'unknown'}" does not match pinned v${GITLEAKS_VERSION}.`,
    );
    return null;
  }

  return { type: 'docker', version: `v${GITLEAKS_VERSION} (docker digest-pinned)` };
}

function normalizeFindingPath(rawFile, scanDirPrefix) {
  let normalized = String(rawFile ?? '').replace(/\\/g, '/');
  const prefixes = ['/scan/', '/repo/'];
  if (scanDirPrefix) {
    const cleanPrefix = scanDirPrefix.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    prefixes.unshift(cleanPrefix);
  }
  for (const prefix of prefixes) {
    if (normalized.startsWith(prefix)) {
      normalized = normalized.slice(prefix.length);
      break;
    }
  }
  return normalized || 'unknown';
}

function printRedactedGitleaksReport(reportPath, scanLabel, scanDirPrefix) {
  if (!fs.existsSync(reportPath)) {
    return;
  }
  let findings;
  try {
    const raw = fs.readFileSync(reportPath, 'utf8').trim();
    findings = raw ? JSON.parse(raw) : [];
  } catch {
    console.error(`[secret-scan] Unable to parse redacted JSON report for ${scanLabel}.`);
    return;
  }
  if (!Array.isArray(findings) || findings.length === 0) {
    return;
  }
  console.error(
    `[secret-scan] Redacted diagnostic findings for ${scanLabel} (${findings.length}):`,
  );
  for (const item of findings) {
    const file = normalizeFindingPath(item?.File, scanDirPrefix);
    const line = item?.StartLine ?? '?';
    const rule = item?.RuleID ?? 'unknown';
    const entropy = typeof item?.Entropy === 'number' ? item.Entropy.toFixed(6) : '?';
    const commitPart = item?.Commit ? ` commit=${item.Commit}` : '';
    const fingerprint = item?.Fingerprint ?? 'unknown';
    console.error(
      `  - ${file}:${line} rule=${rule} entropy=${entropy}${commitPart} fingerprint=${fingerprint} secret=[REDACTED]`,
    );
  }
}

function runGitleaksDir(backend, scanDir, scanLabel) {
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowforge-secret-report-'));
  const reportPath = path.join(reportDir, 'report.json');
  try {
    const args =
      backend.type === 'local'
        ? [
            'dir',
            scanDir,
            '--config',
            CONFIG_PATH,
            '--redact=100',
            '--no-banner',
            '--report-format',
            'json',
            '--report-path',
            reportPath,
          ]
        : [
            'run',
            '--rm',
            '-v',
            `${toDockerPath(scanDir)}:/scan:ro`,
            '-v',
            `${toDockerPath(CONFIG_PATH)}:/config/.gitleaks.toml:ro`,
            '-v',
            `${toDockerPath(reportDir)}:/report`,
            GITLEAKS_DOCKER_IMAGE,
            'dir',
            '/scan',
            '--config',
            '/config/.gitleaks.toml',
            '--redact=100',
            '--no-banner',
            '--report-format',
            'json',
            '--report-path',
            '/report/report.json',
          ];

    const cmd = backend.type === 'local' ? 'gitleaks' : 'docker';
    const result = spawnSync(cmd, args, {
      encoding: 'utf8',
      stdio: 'inherit',
    });
    const status = result.status ?? 1;
    if (status !== 0) {
      printRedactedGitleaksReport(reportPath, scanLabel, scanDir);
    }
    return status;
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

function runGitleaksWorkingTree(backend, workingTreeFiles) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowforge-secret-scan-wt-'));
  try {
    for (const relPath of workingTreeFiles) {
      if (relPath === '.gitleaksignore' || relPath === 'pnpm-lock.yaml') {
        continue;
      }
      const src = path.join(REPO_ROOT, relPath);
      if (!fs.existsSync(src)) {
        continue;
      }
      const stat = fs.statSync(src);
      if (!stat.isFile()) {
        continue;
      }
      const dest = path.join(tmpDir, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
    return runGitleaksDir(backend, tmpDir, 'working-tree');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runGitleaksStagedIndex(backend, stagedFiles) {
  if (stagedFiles.length === 0) {
    return { status: 0, scannedCount: 0 };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowforge-secret-scan-idx-'));
  let scannedCount = 0;
  try {
    for (const relPath of stagedFiles) {
      if (relPath === '.gitleaksignore' || relPath === 'pnpm-lock.yaml') {
        continue;
      }
      const blob = readStagedBlob(relPath);
      const dest = path.join(tmpDir, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, blob);
      scannedCount += 1;
    }
    if (scannedCount === 0) {
      return { status: 0, scannedCount: 0 };
    }
    const status = runGitleaksDir(backend, tmpDir, 'staged-index');
    return { status, scannedCount };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runGitleaksGitHistory(backend) {
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowforge-secret-report-git-'));
  const reportPath = path.join(reportDir, 'report.json');
  try {
    const args =
      backend.type === 'local'
        ? [
            'git',
            REPO_ROOT,
            '--config',
            CONFIG_PATH,
            '--gitleaks-ignore-path',
            IGNORE_PATH,
            '--redact=100',
            '--no-banner',
            '--report-format',
            'json',
            '--report-path',
            reportPath,
          ]
        : [
            'run',
            '--rm',
            '-v',
            `${toDockerPath(REPO_ROOT)}:/repo:ro`,
            '-v',
            `${toDockerPath(reportDir)}:/report`,
            GITLEAKS_DOCKER_IMAGE,
            'git',
            '/repo',
            '--config',
            '/repo/.gitleaks.toml',
            '--gitleaks-ignore-path',
            '/repo/.gitleaksignore',
            '--redact=100',
            '--no-banner',
            '--report-format',
            'json',
            '--report-path',
            '/report/report.json',
          ];

    const cmd = backend.type === 'local' ? 'gitleaks' : 'docker';
    const result = spawnSync(cmd, args, {
      encoding: 'utf8',
      stdio: 'inherit',
    });
    const status = result.status ?? 1;
    if (status !== 0) {
      printRedactedGitleaksReport(reportPath, 'git-history', REPO_ROOT);
    }
    return status;
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

function main() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error('[secret-scan] Missing .gitleaks.toml at repository root.');
    process.exit(1);
  }

  let hasFailure = false;
  const { files: workingTreeFiles, trackedCount, untrackedCount } = collectWorkingTreeFiles();
  const stagedFiles = collectStagedFiles();

  console.log(
    `[secret-scan] Step 1/4: Fast pattern check across ${workingTreeFiles.length} working-tree file(s) (${trackedCount} tracked, ${untrackedCount} untracked non-ignored) and ${stagedFiles.length} staged index blob(s)...`,
  );
  const fastFindings = runFastRegexScan(workingTreeFiles, stagedFiles);
  if (fastFindings.length > 0) {
    console.error(
      `[secret-scan] FAILED: ${fastFindings.length} prohibited secret pattern(s) detected (redacted):`,
    );
    for (const f of fastFindings) {
      console.error(`  - ${f.file}:${f.line} rule=${f.rule} length=${f.length} [REDACTED]`);
    }
    hasFailure = true;
  } else {
    console.log('[secret-scan] Step 1/4 passed (0 pattern matches).');
  }

  const backend = detectScannerBackend();
  if (!backend) {
    console.error(
      `[secret-scan] FAILED: Pinned Gitleaks v${GITLEAKS_VERSION} is required (neither matching local 'gitleaks' binary nor digest-pinned Docker image is available).`,
    );
    process.exit(1);
  }

  console.log(
    `[secret-scan] Step 2/4: Gitleaks ${backend.version} working-tree scan (${workingTreeFiles.length} file(s), no ignore file)...`,
  );
  const dirStatus = runGitleaksWorkingTree(backend, workingTreeFiles);
  if (dirStatus !== 0) {
    console.error('[secret-scan] FAILED: Gitleaks working-tree scan reported findings.');
    hasFailure = true;
  } else {
    console.log('[secret-scan] Step 2/4 passed (0 working-tree findings).');
  }

  console.log(
    `[secret-scan] Step 3/4: Gitleaks ${backend.version} staged Git index scan (no ignore file)...`,
  );
  const stagedResult = runGitleaksStagedIndex(backend, stagedFiles);
  if (stagedResult.status !== 0) {
    console.error('[secret-scan] FAILED: Gitleaks staged Git index scan reported findings.');
    hasFailure = true;
  } else {
    console.log(
      `[secret-scan] Step 3/4 passed (${stagedResult.scannedCount} staged blob(s), 0 findings).`,
    );
  }

  console.log(
    `[secret-scan] Step 4/4: Gitleaks ${backend.version} Git history scan (with narrow .gitleaksignore)...`,
  );
  const gitStatus = runGitleaksGitHistory(backend);
  if (gitStatus !== 0) {
    console.error(
      '[secret-scan] FAILED: Gitleaks Git history scan reported un-allowlisted findings.',
    );
    hasFailure = true;
  } else {
    console.log('[secret-scan] Step 4/4 passed (0 un-allowlisted history findings).');
  }

  if (hasFailure) {
    console.error('[secret-scan] ONE OR MORE CHECKS FAILED.');
    process.exit(1);
  }
  console.log('[secret-scan] ALL CHECKS PASSED.');
}

main();
