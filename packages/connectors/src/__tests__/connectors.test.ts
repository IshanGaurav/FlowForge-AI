import { describe, expect, it } from 'vitest';
import { InMemoryFixtureProvider } from '../fixture/in-memory-fixture-provider';
import {
  computeEffectRequestDigest,
  computeLogicalEffectKey,
  createDefaultConnectorRegistry,
} from '../registry';
import { neutralizeSlackMentions } from '../slack/slack-connector';
import type { ConnectorExecutionContext, ConnectorPolicy, ResolvedCredential } from '../types';

const BASE_POLICY: ConnectorPolicy = {
  fixtureModeEnabled: true,
  allowLiveWrites: false,
  httpAllowedHosts: ['api.example.com'],
  httpAllowedPorts: [443],
  requestTimeoutMs: 5000,
};

function makeCred(
  type: ResolvedCredential['type'],
  overrides: Partial<ResolvedCredential> = {},
): ResolvedCredential {
  return {
    id: 'cred-1',
    workspaceId: 'ws-1',
    type,
    label: 'Test Cred',
    isFixture: true,
    metadata: {},
    secret: { token: 'fixture-only-not-real' },
    ...overrides,
  };
}

function makeCtx(
  cred: ResolvedCredential | undefined,
  transportMode: 'fixture' | 'live' = 'fixture',
  logicalEffectKey = 'eff_test_1',
): ConnectorExecutionContext {
  return {
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'node-1',
    logicalEffectKey,
    credential: cred,
    transportMode,
    policy: BASE_POLICY,
    signal: new AbortController().signal,
    refContext: { input: { title: 'Crash' }, prev: { summary: 'Triaged <!channel>' }, nodes: {} },
  };
}

describe('Connector registry, fixtures, reconciliation & write gates (unit)', () => {
  it('produces stable logical effect keys and canonical request digests', () => {
    const k1 = computeLogicalEffectKey({
      runId: 'r1',
      nodeRunId: 'n1',
      action: 'github:addComment',
    });
    const k2 = computeLogicalEffectKey({
      runId: 'r1',
      nodeRunId: 'n1',
      action: 'github:addComment',
    });
    const k3 = computeLogicalEffectKey({
      runId: 'r1',
      nodeRunId: 'n2',
      action: 'github:addComment',
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);

    const d1 = computeEffectRequestDigest({
      connectorKind: 'github',
      action: 'addComment',
      target: { b: 2, a: 1 },
    });
    const d2 = computeEffectRequestDigest({
      connectorKind: 'github',
      action: 'addComment',
      target: { a: 1, b: 2 },
    });
    expect(d1).toBe(d2);
  });

  it('executes GitHub reads & fixture writes with deterministic reconciliation and repo scope checks', async () => {
    const fixture = new InMemoryFixtureProvider();
    const registry = createDefaultConnectorRegistry(fixture);
    const ghRead = registry.get('githubRead')!;
    const ghAction = registry.get('githubAction')!;

    const readCred = makeCred('GITHUB_TOKEN', { metadata: { allowedRepos: ['acme/demo'] } });
    const readRes = await ghRead.execute(
      { operation: 'listIssues', owner: 'acme', repo: 'demo', limit: 2 },
      makeCtx(readCred),
    );
    expect(readRes.output.fixtureMode).toBe(true);
    expect(readRes.output.count).toBe(2);

    // Repo restriction enforced.
    await expect(
      ghRead.execute(
        { operation: 'listIssues', owner: 'other', repo: 'secret' },
        makeCtx(readCred),
      ),
    ).rejects.toMatchObject({ code: 'GITHUB_REPO_NOT_ALLOWED' });

    // Fixture write + reconciliation confirms marker without duplicate write.
    const writeRes = await ghAction.execute(
      {
        operation: 'addComment',
        owner: 'acme',
        repo: 'demo',
        issueNumber: 7,
        commentBody: 'Hello {{prev.summary}}',
      },
      makeCtx(readCred, 'fixture', 'eff_gh_7'),
    );
    expect(writeRes.externalRef).toBeTruthy();
    const rec = await ghAction.reconcile!(
      { operation: 'addComment', owner: 'acme', repo: 'demo', issueNumber: 7 },
      makeCtx(readCred, 'fixture', 'eff_gh_7'),
    );
    expect(rec.status).toBe('confirmed');
    expect(fixture.listRecords()).toHaveLength(1);
  });

  it('neutralizes Slack broadcast mentions, enforces channel allowlist, and returns uncertain on reconciliation', async () => {
    expect(neutralizeSlackMentions('Alert <!channel> and @here!')).toBe(
      'Alert [channel disabled] and @ here!',
    );

    const fixture = new InMemoryFixtureProvider();
    const registry = createDefaultConnectorRegistry(fixture);
    const slack = registry.get('slackNotify')!;
    const cred = makeCred('SLACK_BOT_TOKEN', { metadata: { allowedChannels: ['#engineering'] } });

    await expect(
      slack.execute({ channel: '#general', messageTemplate: 'hi' }, makeCtx(cred)),
    ).rejects.toMatchObject({ code: 'SLACK_CHANNEL_NOT_ALLOWED' });

    const res = await slack.execute(
      { channel: '#engineering', messageTemplate: 'Report: {{prev.summary}}' },
      makeCtx(cred, 'fixture', 'eff_slack_1'),
    );
    expect(res.output.fixtureMode).toBe(true);
    expect(String(res.output.messagePreview)).toContain('[channel disabled]');

    const rec = await slack.reconcile!(
      { channel: '#engineering' },
      makeCtx(cred, 'fixture', 'eff_slack_1'),
    );
    expect(rec.status).toBe('uncertain');
  });

  it('blocks live external writes across GitHub, Slack, and HTTP when allowLiveWrites is false', async () => {
    const registry = createDefaultConnectorRegistry();

    await expect(
      registry.get('githubAction')!.execute(
        {
          operation: 'addComment',
          owner: 'acme',
          repo: 'demo',
          issueNumber: 1,
          commentBody: 'x',
        },
        makeCtx(makeCred('GITHUB_TOKEN', { isFixture: false }), 'live'),
      ),
    ).rejects.toMatchObject({ code: 'LIVE_WRITE_APPROVAL_REQUIRED' });

    await expect(
      registry
        .get('slackNotify')!
        .execute(
          { channel: '#engineering', messageTemplate: 'x' },
          makeCtx(makeCred('SLACK_BOT_TOKEN', { isFixture: false }), 'live'),
        ),
    ).rejects.toMatchObject({ code: 'LIVE_WRITE_APPROVAL_REQUIRED' });

    await expect(
      registry
        .get('httpRequest')!
        .execute(
          { method: 'POST', url: 'https://api.example.com/hook' },
          makeCtx(makeCred('HTTP_BEARER', { isFixture: false }), 'live'),
        ),
    ).rejects.toMatchObject({ code: 'LIVE_WRITE_APPROVAL_REQUIRED' });

    // User-supplied config fields cannot force fixture mode or bypass live-write gating.
    await expect(
      registry.get('httpRequest')!.execute(
        {
          method: 'POST',
          url: 'https://api.example.com/hook',
          fixtureMode: true,
          isFixture: true,
          allowLiveWrites: true,
        },
        makeCtx(makeCred('HTTP_BEARER', { isFixture: false }), 'live'),
      ),
    ).rejects.toMatchObject({ code: 'LIVE_WRITE_APPROVAL_REQUIRED' });

    // Missing GitHub effect lookup must return 'uncertain', never 'not_found'.
    const fixture = new InMemoryFixtureProvider();
    const missingLookup = await fixture.githubLookupEffect({
      logicalEffectKey: 'eff_nonexistent',
      operation: 'addComment',
      owner: 'acme',
      repo: 'demo',
      issueNumber: 99,
    });
    expect(missingLookup.status).toBe('uncertain');
  });
});
