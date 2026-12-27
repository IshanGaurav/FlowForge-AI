import { ExecutionError } from '@flowforge/engine';
import { verifyConnectorAuthorizationGrant } from '../authorization-grant';
import {
  SsrfPolicyError,
  executeSsrfProtectedRequest,
  redactUrlForLog,
  sanitizeUserHeaders,
} from './ssrf-policy';
import type { ConnectorDescriptor, FixtureProviderClient, ReconciliationResult } from '../types';

function isWriteMethod(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD';
}

export function createHttpRequestConnector(
  fixtureProvider: FixtureProviderClient,
  liveTransport: typeof executeSsrfProtectedRequest = executeSsrfProtectedRequest,
): ConnectorDescriptor {
  return {
    nodeType: 'httpRequest',
    connectorKind: 'http',
    requiredCredentialTypes: ['HTTP_BEARER', 'HTTP_API_KEY'],
    isSideEffecting: (cfg) => isWriteMethod(String(cfg.method ?? 'GET').toUpperCase()),
    getActionName: (cfg) => `http:${String(cfg.method ?? 'GET').toUpperCase()}`,
    async execute(config, ctx) {
      const configuredMethod = String(config.method ?? 'GET').toUpperCase();
      const writeMethod = isWriteMethod(configuredMethod);
      const approved =
        (writeMethod && ctx.transportMode !== 'fixture') || ctx.authorizationGrant !== undefined
          ? verifyConnectorAuthorizationGrant(ctx.authorizationGrant, {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              nodeId: ctx.nodeId,
              logicalEffectKey: ctx.logicalEffectKey,
              transportMode: ctx.transportMode,
              connectorKind: 'http',
              action: `http:${configuredMethod}`,
            })
          : undefined;
      if (approved && approved.connectorKind !== 'http') {
        throw new ExecutionError(
          'PERMANENT',
          'APPROVAL_CONNECTOR_MISMATCH',
          `Approved proposal connector "${approved.connectorKind}" does not match httpRequest.`,
        );
      }
      const method = (approved ? approved.method : String(config.method ?? 'GET').toUpperCase()) as
        'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      const url = approved ? approved.url : String(config.url ?? '').trim();
      const followRedirects = Boolean(config.followRedirects ?? false);

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        throw new ExecutionError('PERMANENT', 'INVALID_URL', 'HTTP connector URL is invalid.');
      }

      if (isWriteMethod(method) && ctx.transportMode !== 'fixture') {
        if (!ctx.policy.allowLiveWrites) {
          throw new ExecutionError(
            'PERMANENT',
            'LIVE_WRITE_APPROVAL_REQUIRED',
            `Live HTTP ${method} requests remain disabled by server policy (CONNECTOR_LIVE_WRITES_ENABLED=false).`,
          );
        }
        if (!approved) {
          throw new ExecutionError(
            'PERMANENT',
            'LIVE_WRITE_APPROVAL_REQUIRED',
            `Live HTTP ${method} requests require an exact-action human approval binding.`,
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

      if (ctx.credential) {
        const credHosts = ctx.credential.metadata.allowedHosts;
        if (credHosts && credHosts.length > 0) {
          const targetHost = parsedUrl.hostname.toLowerCase();
          if (!credHosts.some((h) => h.toLowerCase() === targetHost)) {
            throw new ExecutionError(
              'PERMANENT',
              'HTTP_HOST_NOT_ALLOWED_FOR_CREDENTIAL',
              `Credential "${ctx.credential.label}" is not authorized for host "${targetHost}".`,
            );
          }
        }
      }

      const safeHeaders = approved
        ? sanitizeUserHeaders(approved.headers)
        : sanitizeUserHeaders(config.headers as Record<string, string> | undefined);
      const effectiveBody = approved
        ? (approved.body ?? undefined)
        : (config.body as Record<string, unknown> | undefined);

      if (ctx.transportMode === 'fixture') {
        if (!ctx.policy.fixtureModeEnabled) {
          throw new ExecutionError(
            'PERMANENT',
            'FIXTURE_MODE_DISABLED',
            'Fixture mode is disabled.',
          );
        }
        const fixtureRes = await fixtureProvider.httpRequest({
          logicalEffectKey: ctx.logicalEffectKey,
          method,
          url,
          headers: safeHeaders,
          body: effectiveBody,
        });
        return {
          externalRef: fixtureRes.externalRef,
          output: fixtureRes.output,
        };
      }

      const authHeaders: Record<string, string> = {};
      if (ctx.credential) {
        if (ctx.credential.type === 'HTTP_BEARER') {
          authHeaders.Authorization = `Bearer ${String(ctx.credential.secret.token ?? '')}`;
        } else if (ctx.credential.type === 'HTTP_API_KEY') {
          const headerName = String(ctx.credential.secret.headerName ?? 'X-API-Key');
          authHeaders[headerName] = String(ctx.credential.secret.headerValue ?? '');
        }
      }

      try {
        const res = await liveTransport({
          method,
          url,
          headers: safeHeaders,
          authHeaders,
          body:
            isWriteMethod(method) && effectiveBody !== undefined
              ? JSON.stringify(effectiveBody)
              : undefined,
          signal: ctx.signal,
          policy: {
            allowedHosts: ctx.policy.httpAllowedHosts,
            allowedPorts: ctx.policy.httpAllowedPorts,
            allowRedirects: followRedirects,
            timeoutMs: ctx.policy.requestTimeoutMs,
          },
        });

        const text = res.body.toString('utf8');
        let parsedBody: unknown = text.slice(0, 16_384);
        const contentType = res.headers['content-type'] ?? '';
        if (contentType.includes('application/json')) {
          try {
            parsedBody = JSON.parse(text);
          } catch {
            // Keep bounded text fallback.
          }
        }

        if (res.status === 429 || res.status >= 500) {
          const retrySec = Number(res.headers['retry-after']);
          throw new ExecutionError(
            isWriteMethod(method) ? 'UNKNOWN_UNSAFE' : 'TRANSIENT',
            `HTTP_${res.status}`,
            `Remote host returned HTTP ${res.status}.`,
            Number.isFinite(retrySec) && retrySec > 0
              ? { retryAfterMs: retrySec * 1000 }
              : undefined,
          );
        }

        return {
          output: {
            fixtureMode: false,
            method,
            status: res.status,
            url: redactUrlForLog(res.finalUrl),
            redirectCount: res.redirectCount,
            data: parsedBody,
          },
        };
      } catch (error) {
        if (error instanceof ExecutionError) throw error;
        if (error instanceof SsrfPolicyError) {
          const isTransient = error.code === 'REQUEST_TIMEOUT' || error.code === 'NETWORK_ERROR';
          const isCancelled = error.code === 'REQUEST_ABORTED';
          throw new ExecutionError(
            isCancelled
              ? 'CANCELLED'
              : isTransient
                ? isWriteMethod(method)
                  ? 'UNKNOWN_UNSAFE'
                  : 'TRANSIENT'
                : 'PERMANENT',
            error.code,
            error.message,
          );
        }
        throw new ExecutionError('PERMANENT', 'HTTP_CONNECTOR_ERROR', 'HTTP request failed.');
      }
    },
    async reconcile(config, ctx): Promise<ReconciliationResult> {
      if (ctx.transportMode === 'fixture') {
        return fixtureProvider.httpLookupEffect({
          logicalEffectKey: ctx.logicalEffectKey,
          method: String(config.method ?? 'POST').toUpperCase(),
          url: String(config.url ?? ''),
        });
      }
      return {
        status: 'uncertain',
        note: 'Arbitrary HTTP side effects cannot be automatically reconciled; quarantined as NEEDS_REVIEW.',
      };
    },
  };
}
