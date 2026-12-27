import fs from 'node:fs';
import path from 'node:path';

/**
 * Automated documentation link & image path validator.
 * Checks all relative Markdown links/images in README.md, SECURITY.md, CHANGELOG.md,
 * benchmarks/README.md, and docs/**\/*.md resolve to real files or directories.
 */

const ROOT = process.cwd();
const TARGET_FILES = [
  path.join(ROOT, 'README.md'),
  path.join(ROOT, 'SECURITY.md'),
  path.join(ROOT, 'CHANGELOG.md'),
  path.join(ROOT, 'benchmarks', 'README.md'),
];

function walkMarkdown(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
}

walkMarkdown(path.join(ROOT, 'docs'), TARGET_FILES);

// Ignore fenced code blocks when scanning Markdown links
function stripCodeFences(content) {
  const lines = content.split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push('');
      continue;
    }
    out.push(inFence ? '' : line);
  }
  return out.join('\n');
}

const LINK_REGEX = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const broken = [];
let checked = 0;

for (const file of TARGET_FILES) {
  if (!fs.existsSync(file)) continue;
  const relFile = path.relative(ROOT, file).replace(/\\/g, '/');
  const text = stripCodeFences(fs.readFileSync(file, 'utf8'));
  let match;
  while ((match = LINK_REGEX.exec(text)) !== null) {
    const rawTarget = match[1];
    if (
      rawTarget.startsWith('http://') ||
      rawTarget.startsWith('https://') ||
      rawTarget.startsWith('mailto:') ||
      rawTarget.startsWith('#')
    ) {
      continue;
    }
    // Strip optional #anchor or query
    let cleanTarget = rawTarget.split('#')[0].split('?')[0];
    if (!cleanTarget) continue;

    let resolvedPath;
    if (cleanTarget.startsWith('file:///')) {
      const fileUrlPath = decodeURIComponent(cleanTarget.replace(/^file:\/\/\//, ''));
      resolvedPath = path.normalize(fileUrlPath);
    } else {
      resolvedPath = path.resolve(path.dirname(file), decodeURIComponent(cleanTarget));
    }

    checked += 1;
    if (!fs.existsSync(resolvedPath)) {
      broken.push({ file: relFile, link: rawTarget, resolved: resolvedPath });
    }
  }
}

console.log(
  JSON.stringify({
    filesScanned: TARGET_FILES.filter((f) => fs.existsSync(f)).length,
    linksChecked: checked,
    brokenCount: broken.length,
    broken,
  }),
);

if (broken.length > 0) {
  process.exit(1);
}
