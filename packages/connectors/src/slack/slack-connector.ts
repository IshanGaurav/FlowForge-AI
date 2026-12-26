import { ExecutionError, interpolateSafeTemplate } from '@flowforge/engine';
import { executeSsrfProtectedRequest } from '../http/ssrf-policy';
import type { ConnectorDescriptor, FixtureProviderClient, ReconciliationResult } from '../types';

const SLACK_API_HOST = 'slack.com';
const SLACK_HOOKS_HOST = 'hooks.slack.com';

/**
 * Neutralizes Slack broadcast mentions (`<!channel>`, `<!here>`, `<!everyone>`, `@channel`, `@here`)
 * so untrusted workflow data cannot accidentally page entire workspaces.
 */
export function neutralizeSlackMentions(text: string): string {
  return text
    .replace(/<!(channel|here|everyone)(\|[^>]*)?>/gi, '[$1 disabled]')
    .replace(/@(channel|here|everyone)\b/gi, '@ $1');
}

export function createSlackNotifyConnector(
  fixtureProvider: FixtureProviderClient,
): ConnectorDescriptor {
  return {
    nodeType: 'slackNotify',
    connectorKind: 'slack',
    requiredCredentialTypes: ['SLACK_BOT_TOKEN', 'SLACK_WEBHOOK'],
    isSideEffecting: () => true,
    getActionName: () => 'slack:notify',
    async execute(config, ctx) {
      const channel = String(config.channel ?? '').trim();
      const rawTemplate = String(config.messageTemplate ?? '').trim();
      if (!channel || !rawTemplate) {
        throw new ExecutionError(
          'PERMANENT',
          'INVALID_NODE_CONFIG',
          'slackNotify requires non-empty channel and messageTemplate.',
        );
      }
      if (!ctx.credential) {
        throw new ExecutionError(
          'PERMANENT',
          'CREDENTIAL_REQUIRED',
          'Slack Notify requires a valid workspace credential reference.',
        );
      }

      const allowedChannels = ctx.credential.metadata.allowedChannels;
      if (allowedChannels && allowedChannels.length > 0) {
        const normalizedChannel = channel.toLowerCase();
        if (!allowedChannels.some((c) => c.toLowerCase() === normalizedChannel)) {
          throw new ExecutionError(
            'PERMANENT',
            'SLACK_CHANNEL_NOT_ALLOWED',
            `Slack channel "${channel}" is not permitted by credential "${ctx.credential.label}".`,
          );
        }
      }

      if (ctx.transportMode !== 'fixture' && !ctx.policy.allowLiveWrites) {
        throw new ExecutionError(
          'PERMANENT',
          'LIVE_WRITE_APPROVAL_REQUIRED',
          'Real Slack notifications remain gated until Phase 8 exact-action human approval is enabled.',
        );
      }

      const renderedText = neutralizeSlackMentions(
        interpolateSafeTemplate(rawTemplate, ctx.refContext, 2000),
      );

      if (ctx.transportMode === 'fixture') {
        if (!ctx.policy.fixtureModeEnabled) {
          throw new ExecutionError(
            'PERMANENT',
            'FIXTURE_MODE_DISABLED',
            'Fixture mode is disabled.',
          );
        }
        return fixtureProvider.slackPost({
          logicalEffectKey: ctx.logicalEffectKey,
          channel,
          text: renderedText,
        });
      }

      if (ctx.credential.type === 'SLACK_BOT_TOKEN') {
        const botToken = String(ctx.credential.secret.botToken ?? '');
        const res = await executeSsrfProtectedRequest({
          method: 'POST',
          url: 'https://slack.com/api/chat.postMessage',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          authHeaders: { Authorization: `Bearer ${botToken}` },
          body: JSON.stringify({
            channel,
            text: renderedText,
            unfurl_links: false,
            unfurl_media: false,
          }),
          signal: ctx.signal,
          policy: {
            allowedHosts: [SLACK_API_HOST],
            allowedPorts: [443],
            allowRedirects: false,
            timeoutMs: ctx.policy.requestTimeoutMs,
          },
        });
        if (res.status < 200 || res.status >= 300) {
          throw new ExecutionError(
            res.status >= 500 || res.status === 429 ? 'UNKNOWN_UNSAFE' : 'PERMANENT',
            `SLACK_HTTP_${res.status}`,
            `Slack API returned HTTP ${res.status}.`,
          );
        }
        const parsed = JSON.parse(res.body.toString('utf8')) as {
          ok?: boolean;
          ts?: string;
          error?: string;
        };
        if (!parsed.ok) {
          throw new ExecutionError(
            'PERMANENT',
            'SLACK_API_ERROR',
            `Slack error: ${parsed.error ?? 'unknown'}`,
          );
        }
        return {
          externalRef: parsed.ts ? `slack-ts-${parsed.ts}` : undefined,
          output: {
            fixtureMode: false,
            channel,
            externalRef: parsed.ts ?? null,
          },
        };
      }

      if (ctx.credential.type === 'SLACK_WEBHOOK') {
        const webhookUrl = String(ctx.credential.secret.webhookUrl ?? '');
        const res = await executeSsrfProtectedRequest({
          method: 'POST',
          url: webhookUrl,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ text: renderedText }),
          signal: ctx.signal,
          policy: {
            allowedHosts: [SLACK_HOOKS_HOST],
            allowedPorts: [443],
            allowRedirects: false,
            timeoutMs: ctx.policy.requestTimeoutMs,
          },
        });
        if (res.status < 200 || res.status >= 300) {
          throw new ExecutionError(
            res.status >= 500 || res.status === 429 ? 'UNKNOWN_UNSAFE' : 'PERMANENT',
            `SLACK_WEBHOOK_HTTP_${res.status}`,
            `Slack webhook returned HTTP ${res.status}.`,
          );
        }
        return {
          output: {
            fixtureMode: false,
            channel,
            delivered: true,
          },
        };
      }

      throw new ExecutionError(
        'PERMANENT',
        'CREDENTIAL_TYPE_MISMATCH',
        'Incompatible Slack credential type.',
      );
    },
    async reconcile(config, ctx): Promise<ReconciliationResult> {
      if (ctx.transportMode === 'fixture') {
        return fixtureProvider.slackLookupEffect({
          logicalEffectKey: ctx.logicalEffectKey,
          channel: String(config.channel ?? ''),
        });
      }
      // Conservative policy: never blindly resend uncertain Slack deliveries.
      return {
        status: 'uncertain',
        note: 'Slack message delivery cannot be conclusively reconciled automatically; requires manual review.',
      };
    },
  };
}
