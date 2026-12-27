// Strict target allowlist for k6 benchmarks.
// Refuses any host outside loopback or the isolated Docker Compose network.
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', 'api', 'web']);

export function getValidatedBaseUrl() {
  const raw = (__ENV.BASE_URL || 'http://api:4000').replace(/\/+$/, '');
  const match = /^https?:\/\/([^/:]+)(?::\d+)?(?:\/|$)/.exec(raw);
  if (!match || !ALLOWED_HOSTS.has(match[1].toLowerCase())) {
    throw new Error(`Benchmark target host refused by safety allowlist: ${raw}`);
  }
  return raw;
}

export function getAllowedOrigin() {
  return __ENV.ORIGIN || 'http://127.0.0.1:13000';
}

export function hmacHeaders(body, signatureHex) {
  return {
    'Content-Type': 'application/json',
    'X-GitHub-Event': 'issues',
    'X-GitHub-Delivery': `bench-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    'X-Hub-Signature-256': `sha256=${signatureHex}`,
  };
}
