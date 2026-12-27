import { createSign } from 'node:crypto';
import { ExecutionError, interpolateSafeTemplate } from '@flowforge/engine';
import { verifyConnectorAuthorizationGrant } from '../authorization-grant';
import { executeSsrfProtectedRequest } from '../http/ssrf-policy';
import type {
  ConnectorDescriptor,
  FixtureProviderClient,
  ReconciliationResult,
  ResolvedCredential,
} from '../types';

const GITHUB_API_HOST = 'api.github.com';
const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_ACCEPT = 'application/vnd.github+json';
const GITHUB_API_VERSION = '2022-11-28';

export function buildGitHubEffectMarker(logicalEffectKey: string): string {
  return `<!-- flowforge-effect:${logicalEffectKey} -->`;
}

function parseRetryAfterMs(headers: Readonly<Record<string, string>>): number | undefined {
  const retryAfter = headers['retry-after'];
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.round(seconds * 1000);
    }
  }
  const reset = headers['x-ratelimit-reset'];
  if (headers['x-ratelimit-remaining'] === '0' && reset) {
    const resetMs = Number(reset) * 1000 - Date.now();
    if (Number.isFinite(resetMs) && resetMs > 0) {
      return Math.round(resetMs);
    }
  }
  return undefined;
}

function classifyGitHubHttpError(
  status: number,
  headers: Readonly<Record<string, string>>,
  isWrite: boolean,
): ExecutionError {
  if (status === 401) {
    return new ExecutionError(
      'PERMANENT',
      'GITHUB_AUTH_FAILED',
      'GitHub authentication failed (401).',
    );
  }
  if (status === 403) {
    const retryAfterMs = parseRetryAfterMs(headers);
    if (retryAfterMs !== undefined) {
      return new ExecutionError(
        isWrite ? 'UNKNOWN_UNSAFE' : 'TRANSIENT',
        'GITHUB_RATE_LIMITED',
        'GitHub secondary/primary rate limit reached.',
        { retryAfterMs },
      );
    }
    return new ExecutionError(
      'PERMANENT',
      'GITHUB_FORBIDDEN',
      'GitHub permission denied (403). Check repository scopes.',
    );
  }
  if (status === 429) {
    return new ExecutionError(
      'TRANSIENT',
      'GITHUB_RATE_LIMITED',
      'GitHub API rate limit exceeded (429).',
      { retryAfterMs: parseRetryAfterMs(headers) },
    );
  }
  if (status === 404 || status === 422 || status === 400) {
    return new ExecutionError(
      'PERMANENT',
      `GITHUB_HTTP_${status}`,
      `GitHub API rejected request with HTTP ${status}.`,
    );
  }
  if (status >= 500) {
    return new ExecutionError(
      isWrite ? 'UNKNOWN_UNSAFE' : 'TRANSIENT',
      `GITHUB_HTTP_${status}`,
      `GitHub API returned server error HTTP ${status}.`,
    );
  }
  return new ExecutionError(
    'PERMANENT',
    `GITHUB_HTTP_${status}`,
    `Unexpected GitHub status ${status}.`,
  );
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signGitHubAppJwt(appId: string, privateKeyPem: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: appId }));
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64Url(signer.sign(privateKeyPem));
  return `${signingInput}.${signature}`;
}

interface CachedInstallToken {
  readonly token: string;
  readonly expiresAtMs: number;
}

const installTokenCache = new Map<string, CachedInstallToken>();

async function resolveGitHubAuthToken(
  credential: ResolvedCredential,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (credential.type === 'GITHUB_TOKEN') {
    const token = credential.secret.token;
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new ExecutionError(
        'PERMANENT',
        'INVALID_CREDENTIAL',
        'GitHub token credential is missing token field.',
      );
    }
    return token.trim();
  }

  if (credential.type === 'GITHUB_APP_INSTALLATION') {
    const appId = String(credential.secret.appId ?? '').trim();
    const installationId = String(credential.secret.installationId ?? '').trim();
    const privateKeyPem = String(credential.secret.privateKeyPem ?? '');
    if (!appId || !installationId || !privateKeyPem) {
      throw new ExecutionError(
        'PERMANENT',
        'INVALID_CREDENTIAL',
        'GitHub App credential requires appId, installationId, and privateKeyPem.',
      );
    }

    const cacheKey = `${credential.workspaceId}:${credential.id}:${installationId}`;
    const cached = installTokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs - 60_000 > Date.now()) {
      return cached.token;
    }

    const jwt = signGitHubAppJwt(appId, privateKeyPem);
    const res = await executeSsrfProtectedRequest({
      method: 'POST',
      url: `${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      headers: {
        Accept: GITHUB_ACCEPT,
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': 'FlowForge-AI/0.6',
      },
      authHeaders: {
        Authorization: `Bearer ${jwt}`,
      },
      signal,
      policy: {
        allowedHosts: [GITHUB_API_HOST],
        allowedPorts: [443],
        allowRedirects: false,
        timeoutMs,
        maxResponseBytes: 65_536,
      },
    });

    if (res.status !== 201) {
      throw classifyGitHubHttpError(res.status, res.headers, false);
    }
    const parsed = JSON.parse(res.body.toString('utf8')) as { token?: string; expires_at?: string };
    if (!parsed.token) {
      throw new ExecutionError(
        'PERMANENT',
        'GITHUB_TOKEN_EXCHANGE_FAILED',
        'Missing installation access token.',
      );
    }
    const expiresAtMs = parsed.expires_at
      ? Date.parse(parsed.expires_at)
      : Date.now() + 30 * 60_000;
    if (installTokenCache.size > 200) {
      installTokenCache.clear();
    }
    installTokenCache.set(cacheKey, { token: parsed.token, expiresAtMs });
    return parsed.token;
  }

  throw new ExecutionError(
    'PERMANENT',
    'CREDENTIAL_TYPE_MISMATCH',
    `Credential type "${credential.type}" is not compatible with GitHub connector.`,
  );
}

function assertRepoAllowed(owner: string, repo: string, credential: ResolvedCredential): void {
  const allowed = credential.metadata.allowedRepos;
  if (allowed && allowed.length > 0) {
    const full = `${owner}/${repo}`.toLowerCase();
    if (!allowed.some((entry) => entry.toLowerCase() === full)) {
      throw new ExecutionError(
        'PERMANENT',
        'GITHUB_REPO_NOT_ALLOWED',
        `Repository "${owner}/${repo}" is not permitted by credential "${credential.label}".`,
      );
    }
  }
}

function assertValidSegment(value: string, label: string): void {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) {
    throw new ExecutionError('PERMANENT', 'INVALID_NODE_CONFIG', `Invalid GitHub ${label}.`);
  }
}

function pickIssueFields(raw: Record<string, unknown>) {
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map((l) => (typeof l === 'string' ? l : (l as { name?: unknown })?.name))
        .filter((l): l is string => typeof l === 'string')
        .slice(0, 20)
    : [];
  return {
    number: typeof raw.number === 'number' ? raw.number : null,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 240) : '',
    state: typeof raw.state === 'string' ? raw.state : '',
    labels,
    url: typeof raw.html_url === 'string' ? raw.html_url : null,
  };
}

export function createGitHubReadConnector(
  fixtureProvider: FixtureProviderClient,
): ConnectorDescriptor {
  return {
    nodeType: 'githubRead',
    connectorKind: 'github',
    requiredCredentialTypes: ['GITHUB_APP_INSTALLATION', 'GITHUB_TOKEN'],
    isSideEffecting: () => false,
    getActionName: (cfg) => `github:${String(cfg.operation ?? 'listIssues')}`,
    async execute(config, ctx) {
      const owner = String(config.owner ?? '').trim();
      const repo = String(config.repo ?? '').trim();
      const operation = String(config.operation ?? 'listIssues');
      const issueNumber = typeof config.issueNumber === 'number' ? config.issueNumber : undefined;
      const ref = typeof config.ref === 'string' ? config.ref : 'main';
      const state = typeof config.state === 'string' ? config.state : 'open';
      const limit = Math.min(50, Math.max(1, typeof config.limit === 'number' ? config.limit : 10));

      assertValidSegment(owner, 'owner');
      assertValidSegment(repo, 'repo');
      if (!ctx.credential) {
        throw new ExecutionError(
          'PERMANENT',
          'CREDENTIAL_REQUIRED',
          'GitHub Read requires a valid workspace credential reference.',
        );
      }
      assertRepoAllowed(owner, repo, ctx.credential);

      if (ctx.transportMode === 'fixture') {
        if (!ctx.policy.fixtureModeEnabled) {
          throw new ExecutionError(
            'PERMANENT',
            'FIXTURE_MODE_DISABLED',
            'Fixture mode is disabled.',
          );
        }
        const output = await fixtureProvider.githubRead({
          operation,
          owner,
          repo,
          issueNumber,
          ref,
          state,
          limit,
        });
        return { output };
      }

      const token = await resolveGitHubAuthToken(
        ctx.credential,
        ctx.policy.requestTimeoutMs,
        ctx.signal,
      );
      let path: string;
      switch (operation) {
        case 'getIssue':
          if (!issueNumber) {
            throw new ExecutionError(
              'PERMANENT',
              'INVALID_NODE_CONFIG',
              'getIssue requires issueNumber.',
            );
          }
          path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`;
          break;
        case 'listIssues':
          path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=${encodeURIComponent(state)}&per_page=${limit}`;
          break;
        case 'listPullRequests':
          path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${encodeURIComponent(state)}&per_page=${limit}`;
          break;
        case 'getChecks':
          path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=${limit}`;
          break;
        default:
          throw new ExecutionError(
            'PERMANENT',
            'UNSUPPORTED_OPERATION',
            `Unsupported GitHub read "${operation}".`,
          );
      }

      const res = await executeSsrfProtectedRequest({
        method: 'GET',
        url: `${GITHUB_API_BASE}${path}`,
        headers: {
          Accept: GITHUB_ACCEPT,
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
          'User-Agent': 'FlowForge-AI/0.6',
        },
        authHeaders: {
          Authorization: `Bearer ${token}`,
        },
        signal: ctx.signal,
        policy: {
          allowedHosts: [GITHUB_API_HOST],
          allowedPorts: [443],
          allowRedirects: false,
          timeoutMs: ctx.policy.requestTimeoutMs,
          maxResponseBytes: 524_288,
        },
      });

      if (res.status < 200 || res.status >= 300) {
        throw classifyGitHubHttpError(res.status, res.headers, false);
      }

      const json = JSON.parse(res.body.toString('utf8')) as unknown;
      const repository = `${owner}/${repo}`;

      if (operation === 'getIssue' && json && typeof json === 'object') {
        return {
          output: {
            fixtureMode: false,
            operation,
            repository,
            issue: pickIssueFields(json as Record<string, unknown>),
          },
        };
      }
      if ((operation === 'listIssues' || operation === 'listPullRequests') && Array.isArray(json)) {
        const items = json
          .slice(0, limit)
          .map((item) => pickIssueFields(item as Record<string, unknown>));
        return {
          output: {
            fixtureMode: false,
            operation,
            repository,
            count: items.length,
            items,
          },
        };
      }
      if (operation === 'getChecks' && json && typeof json === 'object') {
        const record = json as {
          total_count?: number;
          check_runs?: Array<Record<string, unknown>>;
        };
        const checks = (record.check_runs ?? []).slice(0, limit).map((c) => ({
          name: typeof c.name === 'string' ? c.name.slice(0, 120) : '',
          status: typeof c.status === 'string' ? c.status : '',
          conclusion: typeof c.conclusion === 'string' ? c.conclusion : null,
        }));
        const hasFailure = checks.some(
          (c) => c.conclusion === 'failure' || c.conclusion === 'timed_out',
        );
        return {
          output: {
            fixtureMode: false,
            operation,
            repository,
            ref,
            totalCount: record.total_count ?? checks.length,
            conclusion: hasFailure ? 'failure' : checks.length > 0 ? 'success' : 'unknown',
            checks,
          },
        };
      }
      return { output: { fixtureMode: false, operation, repository } };
    },
  };
}

export function createGitHubActionConnector(
  fixtureProvider: FixtureProviderClient,
  liveTransport: typeof executeSsrfProtectedRequest = executeSsrfProtectedRequest,
): ConnectorDescriptor {
  return {
    nodeType: 'githubAction',
    connectorKind: 'github',
    requiredCredentialTypes: ['GITHUB_APP_INSTALLATION', 'GITHUB_TOKEN'],
    isSideEffecting: () => true,
    getActionName: (cfg) => `github:${String(cfg.operation ?? 'addComment')}`,
    async execute(config, ctx) {
      const expectedAction = `github:${String(config.operation ?? 'addComment')}`;
      const approved =
        ctx.transportMode !== 'fixture' || ctx.authorizationGrant !== undefined
          ? verifyConnectorAuthorizationGrant(ctx.authorizationGrant, {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              nodeId: ctx.nodeId,
              logicalEffectKey: ctx.logicalEffectKey,
              transportMode: ctx.transportMode,
              connectorKind: 'github',
              action: expectedAction,
            })
          : undefined;
      if (approved && approved.connectorKind !== 'github') {
        throw new ExecutionError(
          'PERMANENT',
          'APPROVAL_CONNECTOR_MISMATCH',
          `Approved proposal connector "${approved.connectorKind}" does not match githubAction.`,
        );
      }
      const owner = approved ? approved.owner : String(config.owner ?? '').trim();
      const repo = approved ? approved.repo : String(config.repo ?? '').trim();
      const operation = approved
        ? approved.operation === 'github:addLabels'
          ? 'addLabels'
          : 'addComment'
        : (String(config.operation ?? 'addComment') as 'addComment' | 'addLabels');
      const issueNumber = approved
        ? approved.issueNumber
        : typeof config.issueNumber === 'number'
          ? config.issueNumber
          : 1;

      assertValidSegment(owner, 'owner');
      assertValidSegment(repo, 'repo');
      if (!ctx.credential) {
        throw new ExecutionError(
          'PERMANENT',
          'CREDENTIAL_REQUIRED',
          'GitHub Action requires a valid workspace credential reference.',
        );
      }
      assertRepoAllowed(owner, repo, ctx.credential);

      if (ctx.transportMode !== 'fixture') {
        if (!ctx.policy.allowLiveWrites) {
          throw new ExecutionError(
            'PERMANENT',
            'LIVE_WRITE_APPROVAL_REQUIRED',
            'Real external GitHub writes remain disabled by server policy (CONNECTOR_LIVE_WRITES_ENABLED=false).',
          );
        }
        if (!approved) {
          throw new ExecutionError(
            'PERMANENT',
            'LIVE_WRITE_APPROVAL_REQUIRED',
            'Real external GitHub writes require an exact-action human approval binding.',
          );
        }
      }

      if (approved && approved.transportMode !== ctx.transportMode) {
        throw new ExecutionError(
          'PERMANENT',
          'APPROVAL_TRANSPORT_MISMATCH',
          'Approved proposal transportMode does not match active credential transport.',
        );
      }

      // Use frozen approved payload verbatim when governed; never re-evaluate templates post-approval.
      const commentBody =
        operation === 'addComment'
          ? `${
              approved && approved.operation === 'github:addComment'
                ? approved.commentBody
                : interpolateSafeTemplate(String(config.commentBody ?? ''), ctx.refContext, 3800)
            }\n\n${buildGitHubEffectMarker(ctx.logicalEffectKey)}`
          : undefined;
      const labels =
        approved && approved.operation === 'github:addLabels'
          ? [...approved.labels]
          : Array.isArray(config.labels)
            ? config.labels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
            : [];

      if (operation === 'addComment' && !commentBody?.trim()) {
        throw new ExecutionError(
          'PERMANENT',
          'INVALID_NODE_CONFIG',
          'addComment requires commentBody.',
        );
      }
      if (operation === 'addLabels' && labels.length === 0) {
        throw new ExecutionError(
          'PERMANENT',
          'INVALID_NODE_CONFIG',
          'addLabels requires at least one label.',
        );
      }

      if (ctx.transportMode === 'fixture') {
        if (!ctx.policy.fixtureModeEnabled) {
          throw new ExecutionError(
            'PERMANENT',
            'FIXTURE_MODE_DISABLED',
            'Fixture mode is disabled.',
          );
        }
        return fixtureProvider.githubWrite({
          logicalEffectKey: ctx.logicalEffectKey,
          operation,
          owner,
          repo,
          issueNumber,
          commentBody,
          labels,
        });
      }

      const token = await resolveGitHubAuthToken(
        ctx.credential,
        ctx.policy.requestTimeoutMs,
        ctx.signal,
      );
      const path =
        operation === 'addComment'
          ? `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`
          : `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels`;
      const payload = operation === 'addComment' ? { body: commentBody } : { labels };

      const res = await liveTransport({
        method: 'POST',
        url: `${GITHUB_API_BASE}${path}`,
        headers: {
          Accept: GITHUB_ACCEPT,
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
          'User-Agent': 'FlowForge-AI/0.6',
        },
        authHeaders: {
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: ctx.signal,
        policy: {
          allowedHosts: [GITHUB_API_HOST],
          allowedPorts: [443],
          allowRedirects: false,
          timeoutMs: ctx.policy.requestTimeoutMs,
          maxResponseBytes: 131_072,
        },
      });

      if (res.status < 200 || res.status >= 300) {
        throw classifyGitHubHttpError(res.status, res.headers, true);
      }

      const parsed = JSON.parse(res.body.toString('utf8')) as {
        id?: number | string;
        html_url?: string;
      };
      const externalRef = parsed.id !== undefined ? `gh-${operation}-${parsed.id}` : undefined;
      return {
        externalRef,
        output: {
          fixtureMode: false,
          operation,
          repository: `${owner}/${repo}`,
          issueNumber,
          externalRef: externalRef ?? null,
          url: parsed.html_url ?? null,
        },
      };
    },
    async reconcile(config, ctx): Promise<ReconciliationResult> {
      const owner = String(config.owner ?? '').trim();
      const repo = String(config.repo ?? '').trim();
      const operation = String(config.operation ?? 'addComment') as 'addComment' | 'addLabels';
      const issueNumber = typeof config.issueNumber === 'number' ? config.issueNumber : 1;
      const labels = Array.isArray(config.labels)
        ? config.labels.filter((l): l is string => typeof l === 'string')
        : [];

      if (ctx.transportMode === 'fixture') {
        return fixtureProvider.githubLookupEffect({
          logicalEffectKey: ctx.logicalEffectKey,
          operation,
          owner,
          repo,
          issueNumber,
          labels,
        });
      }

      if (!ctx.credential) {
        return { status: 'uncertain', note: 'Credential unavailable for GitHub reconciliation.' };
      }
      const token = await resolveGitHubAuthToken(
        ctx.credential,
        ctx.policy.requestTimeoutMs,
        ctx.signal,
      );
      const marker = buildGitHubEffectMarker(ctx.logicalEffectKey);

      if (operation === 'addComment') {
        const res = await executeSsrfProtectedRequest({
          method: 'GET',
          url: `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments?per_page=100`,
          headers: {
            Accept: GITHUB_ACCEPT,
            'X-GitHub-Api-Version': GITHUB_API_VERSION,
            'User-Agent': 'FlowForge-AI/0.6',
          },
          authHeaders: { Authorization: `Bearer ${token}` },
          signal: ctx.signal,
          policy: {
            allowedHosts: [GITHUB_API_HOST],
            allowedPorts: [443],
            allowRedirects: false,
            timeoutMs: ctx.policy.requestTimeoutMs,
          },
        });
        if (res.status < 200 || res.status >= 300) {
          return {
            status: 'uncertain',
            note: `GitHub reconciliation lookup returned HTTP ${res.status}.`,
          };
        }
        const comments = JSON.parse(res.body.toString('utf8')) as Array<{
          id?: number;
          body?: string;
        }>;
        const match = Array.isArray(comments)
          ? comments.find((c) => typeof c.body === 'string' && c.body.includes(marker))
          : undefined;
        if (match) {
          return {
            status: 'confirmed',
            externalRef: `gh-addComment-${match.id}`,
            output: { fixtureMode: false, reconciled: true, commentId: match.id },
            note: 'Matched deterministic correlation marker on GitHub issue comment.',
          };
        }
        return {
          status: 'uncertain',
          note: 'Correlation marker not found in first 100 comments; manual review recommended.',
        };
      }

      const res = await executeSsrfProtectedRequest({
        method: 'GET',
        url: `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels?per_page=100`,
        headers: {
          Accept: GITHUB_ACCEPT,
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
          'User-Agent': 'FlowForge-AI/0.6',
        },
        authHeaders: { Authorization: `Bearer ${token}` },
        signal: ctx.signal,
        policy: {
          allowedHosts: [GITHUB_API_HOST],
          allowedPorts: [443],
          allowRedirects: false,
          timeoutMs: ctx.policy.requestTimeoutMs,
        },
      });
      if (res.status < 200 || res.status >= 300) {
        return { status: 'uncertain', note: `GitHub label lookup returned HTTP ${res.status}.` };
      }
      const existingLabels = (JSON.parse(res.body.toString('utf8')) as Array<{ name?: string }>)
        .map((l) => l.name)
        .filter((n): n is string => typeof n === 'string');
      if (labels.length > 0 && labels.every((l) => existingLabels.includes(l))) {
        return {
          status: 'confirmed',
          externalRef: `gh-addLabels-${owner}/${repo}#${issueNumber}`,
          output: { fixtureMode: false, reconciled: true, appliedLabels: labels },
          note: 'Verified all desired labels are present on the target issue.',
        };
      }
      return {
        status: 'uncertain',
        note: 'Desired labels were not observed during read-only lookup; missing lookup is not treated as proof of non-execution.',
      };
    },
  };
}
