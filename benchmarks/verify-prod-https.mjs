import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

/**
 * Local HTTPS Production Authentication Proof (Phase 10.1, strictly INR 0):
 *   1. Verifies negative check: NODE_ENV=production + SESSION_COOKIE_SECURE=false exits non-zero.
 *   2. Generates a disposable self-signed TLS cert/key in an OS temp dir (deleted in finally).
 *   3. Starts a disposable production-mode `api` container (`NODE_ENV=production`,
 *      `SESSION_COOKIE_SECURE=true`, `CORS_ALLOWED_ORIGINS=https://127.0.0.1:13443`).
 *   4. Terminates HTTPS in a local Node `https.createServer` reverse proxy forwarding to the
 *      production API container.
 *   5. Proves over genuine HTTPS:
 *      - `POST /api/v1/auth/register` sets `Secure; HttpOnly; SameSite=Lax` cookie
 *      - `GET /api/v1/auth/me` with that Secure cookie returns HTTP 200
 *      - `POST /api/v1/auth/logout` revokes session & clears cookie
 *      - `GET /api/v1/auth/me` afterward returns HTTP 401
 */

const PROJECT_NET = 'flowforge-isolated_isolated_net';
const API_IMAGE = 'flowforge-ai-api:phase10';
const CONTAINER_NAME = 'ff-prod-https-api-check';
const ENV_FILE = path.resolve(process.cwd(), '.env.isolated');
const HTTPS_PORT = 13443;
const API_HOST_PORT = 14099;

function parseEnvFile(filePath) {
  const map = {};
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) map[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return map;
}

function generateSelfSignedCert(tempDir) {
  const keyPath = path.join(tempDir, 'key.pem');
  const certPath = path.join(tempDir, 'cert.pem');
  // Use openssl from Git/system PATH or fallback inside alpine/node container
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-nodes',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:localhost',
      ],
      { stdio: 'pipe' },
    );
  } catch {
    const mountDir = tempDir.replace(/\\/g, '/');
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '-v',
        `${mountDir}:/certs`,
        'postgres:17.12-alpine',
        'sh',
        '-c',
        'apk add --no-cache openssl >/dev/null && openssl req -x509 -newkey rsa:2048 -keyout /certs/key.pem -out /certs/cert.pem -days 1 -nodes -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1,DNS:localhost',
      ],
      { stdio: 'pipe' },
    );
  }
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
}

function httpsJsonRequest({ method, urlPath, headers = {}, body, ca }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: HTTPS_PORT,
        path: urlPath,
        method,
        ca,
        headers: {
          Origin: `https://127.0.0.1:${HTTPS_PORT}`,
          Connection: 'close',
          ...(payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function main() {
  // 1. Negative check: production rejects SESSION_COOKIE_SECURE=false
  let negExit = 0;
  try {
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '-e',
        'NODE_ENV=production',
        '-e',
        'SESSION_COOKIE_SECURE=false',
        '-e',
        'DATABASE_URL=postgresql://u:p@127.0.0.1:5432/db',
        '-e',
        'VALKEY_URL=redis://127.0.0.1:6379',
        '-e',
        `CORS_ALLOWED_ORIGINS=https://127.0.0.1:${HTTPS_PORT}`,
        '-e',
        `CSRF_SECRET=${crypto.randomBytes(24).toString('hex')}`,
        '-e',
        `CREDENTIAL_ENCRYPTION_KEYS=v1:${crypto.randomBytes(32).toString('base64')}`,
        API_IMAGE,
      ],
      { stdio: 'pipe' },
    );
  } catch (err) {
    negExit = err.status ?? 1;
  }
  if (negExit === 0) {
    throw new Error('Expected production API with SESSION_COOKIE_SECURE=false to exit non-zero.');
  }

  const envMap = parseEnvFile(ENV_FILE);
  const dbUrl = `postgresql://${envMap.POSTGRES_USER}:${envMap.POSTGRES_PASSWORD}@postgres:5432/${envMap.POSTGRES_DB}?schema=public`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-tls-'));
  let tlsServer = null;

  try {
    const { key, cert } = generateSelfSignedCert(tempDir);

    // Ensure clean container name
    try {
      execFileSync('docker', ['rm', '-f', CONTAINER_NAME], { stdio: 'ignore' });
    } catch {
      // ignore
    }

    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '-d',
        '--name',
        CONTAINER_NAME,
        '--network',
        PROJECT_NET,
        '-p',
        `127.0.0.1:${API_HOST_PORT}:4000`,
        '-e',
        'NODE_ENV=production',
        '-e',
        'SESSION_COOKIE_SECURE=true',
        '-e',
        'API_HOST=0.0.0.0',
        '-e',
        'API_PORT=4000',
        '-e',
        `DATABASE_URL=${dbUrl}`,
        '-e',
        'VALKEY_URL=redis://valkey:6379',
        '-e',
        `CORS_ALLOWED_ORIGINS=https://127.0.0.1:${HTTPS_PORT}`,
        '-e',
        `CSRF_SECRET=${envMap.CSRF_SECRET}`,
        '-e',
        `CREDENTIAL_ENCRYPTION_KEY_VERSION=${envMap.CREDENTIAL_ENCRYPTION_KEY_VERSION}`,
        '-e',
        `CREDENTIAL_ENCRYPTION_KEYS=${envMap.CREDENTIAL_ENCRYPTION_KEYS}`,
        '-e',
        `METRICS_SCRAPE_TOKEN=${envMap.METRICS_SCRAPE_TOKEN}`,
        API_IMAGE,
      ],
      { stdio: 'pipe' },
    );

    // Wait for production API readiness
    let ready = false;
    for (let i = 0; i < 30; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${API_HOST_PORT}/api/v1/health/ready`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!ready) throw new Error('Production HTTPS test API failed to become ready.');

    // Local HTTPS reverse proxy terminating TLS and forwarding to production API container
    tlsServer = https.createServer({ key, cert }, async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const fwdHeaders = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (k === 'host' || k === 'connection' || k === 'content-length' || v === undefined) {
            continue;
          }
          fwdHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
        }
        const upstream = await fetch(`http://127.0.0.1:${API_HOST_PORT}${req.url}`, {
          method: req.method,
          headers: fwdHeaders,
          body: req.method !== 'GET' && req.method !== 'HEAD' ? body : undefined,
        });
        console.log('[tls-proxy]', req.method, req.url, '->', upstream.status);
        res.statusCode = upstream.status;
        upstream.headers.forEach((v, k) => {
          const lk = k.toLowerCase();
          if (
            lk !== 'set-cookie' &&
            lk !== 'content-length' &&
            lk !== 'transfer-encoding' &&
            lk !== 'connection' &&
            lk !== 'content-encoding'
          ) {
            res.setHeader(k, v);
          }
        });
        const setCookies = upstream.headers.getSetCookie?.() ?? [];
        if (setCookies.length > 0) {
          res.setHeader('set-cookie', setCookies);
        }
        const resBuf = Buffer.from(await upstream.arrayBuffer());
        res.end(resBuf);
      } catch {
        res.statusCode = 502;
        res.end('proxy error');
      }
    });

    await new Promise((resolve) => tlsServer.listen(HTTPS_PORT, '127.0.0.1', resolve));

    const email = `prod-https-${Date.now()}@flowforge-tls.local`;
    const password = `ProdTls!${crypto.randomBytes(12).toString('base64url')}`;

    const reg = await httpsJsonRequest({
      method: 'POST',
      urlPath: '/api/v1/auth/register',
      body: { email, password, workspaceName: 'Prod HTTPS Proof' },
      ca: cert,
    });
    const setCookies = reg.headers['set-cookie'] ?? [];
    const sessionSetCookie = Array.isArray(setCookies)
      ? setCookies.find((c) => c.startsWith('ff_session='))
      : undefined;
    const hasSecure = /\bSecure\b/i.test(sessionSetCookie ?? '');
    const hasHttpOnly = /\bHttpOnly\b/i.test(sessionSetCookie ?? '');
    const hasSameSiteLax = /\bSameSite=Lax\b/i.test(sessionSetCookie ?? '');
    const cookiePair = (sessionSetCookie ?? '').split(';')[0];

    const meBefore = await httpsJsonRequest({
      method: 'GET',
      urlPath: '/api/v1/auth/me',
      headers: { Cookie: cookiePair },
      ca: cert,
    });

    const logout = await httpsJsonRequest({
      method: 'POST',
      urlPath: '/api/v1/auth/logout',
      headers: { Cookie: cookiePair, 'X-CSRF-Token': reg.json?.csrfToken ?? '' },
      ca: cert,
    });

    const meAfter = await httpsJsonRequest({
      method: 'GET',
      urlPath: '/api/v1/auth/me',
      headers: { Cookie: cookiePair },
      ca: cert,
    });

    const result = {
      passed:
        negExit !== 0 &&
        reg.status === 201 &&
        hasSecure &&
        hasHttpOnly &&
        hasSameSiteLax &&
        meBefore.status === 200 &&
        logout.status === 200 &&
        meAfter.status === 401,
      negativeProdInsecureCookieExit: negExit,
      registerStatus: reg.status,
      cookieFlags: { hasSecure, hasHttpOnly, hasSameSiteLax },
      meAuthenticatedStatus: meBefore.status,
      meAuthenticatedBody: meBefore.text.slice(0, 200),
      logoutStatus: logout.status,
      meAfterLogoutStatus: meAfter.status,
      meAfterLogoutBody: meAfter.text.slice(0, 200),
    };
    console.log(JSON.stringify(result, null, 2));
    if (!result.passed) process.exitCode = 1;
  } finally {
    if (tlsServer) {
      await new Promise((resolve) => tlsServer.close(resolve));
    }
    try {
      execFileSync('docker', ['rm', '-f', CONTAINER_NAME], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
