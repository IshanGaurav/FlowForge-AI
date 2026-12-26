import type { FixtureProviderClient, FixtureProviderRecord, ReconciliationResult } from '../types';

/**
 * Deterministic local fixture provider used strictly when a credential has `isFixture: true`
 * (or inside automated tests). Clearly marks every output with `fixtureMode: true`.
 * Never contacts external hosts and never replaces live credentials silently.
 */
export class InMemoryFixtureProvider implements FixtureProviderClient {
  private readonly records = new Map<string, FixtureProviderRecord>();
  private readonly labelsByIssue = new Map<string, Set<string>>();
  private counter = 0;

  listRecords(): readonly FixtureProviderRecord[] {
    return Array.from(this.records.values());
  }

  getRecord(logicalEffectKey: string): FixtureProviderRecord | undefined {
    return this.records.get(logicalEffectKey);
  }

  clear(): void {
    this.records.clear();
    this.labelsByIssue.clear();
    this.counter = 0;
  }

  async githubRead(params: {
    operation: string;
    owner: string;
    repo: string;
    issueNumber?: number;
    ref?: string;
    state?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const repository = `${params.owner}/${params.repo}`;
    const limit = Math.min(50, Math.max(1, params.limit ?? 10));

    switch (params.operation) {
      case 'getIssue':
        return {
          fixtureMode: true,
          operation: 'getIssue',
          repository,
          issue: {
            number: params.issueNumber ?? 1,
            title: 'Fixture: Worker lease timeout investigation',
            state: params.state ?? 'open',
            labels: ['bug', 'reliability'],
            url: `https://github.com/${repository}/issues/${params.issueNumber ?? 1}`,
          },
        };
      case 'listIssues':
        return {
          fixtureMode: true,
          operation: 'listIssues',
          repository,
          count: Math.min(limit, 2),
          items: [
            {
              number: 101,
              title: 'Fixture: Retry jitter verification',
              state: 'open',
              labels: ['backend'],
            },
            {
              number: 102,
              title: 'Fixture: SSE heartbeat tuning',
              state: 'open',
              labels: ['observability'],
            },
          ].slice(0, limit),
        };
      case 'listPullRequests':
        return {
          fixtureMode: true,
          operation: 'listPullRequests',
          repository,
          count: Math.min(limit, 2),
          items: [
            {
              number: 201,
              title: 'Fixture PR: Add credential vault AAD check',
              state: 'open',
              author: 'flowforge-bot',
            },
            {
              number: 202,
              title: 'Fixture PR: Add cron UTC bounds',
              state: 'open',
              author: 'flowforge-bot',
            },
          ].slice(0, limit),
        };
      case 'getChecks':
        return {
          fixtureMode: true,
          operation: 'getChecks',
          repository,
          ref: params.ref ?? 'main',
          totalCount: 3,
          conclusion: 'success',
          checks: [
            { name: 'format-and-lint', status: 'completed', conclusion: 'success' },
            { name: 'unit-tests', status: 'completed', conclusion: 'success' },
            { name: 'integration-tests', status: 'completed', conclusion: 'success' },
          ],
        };
      default:
        return { fixtureMode: true, operation: params.operation, repository, items: [] };
    }
  }

  async githubWrite(params: {
    logicalEffectKey: string;
    operation: 'addComment' | 'addLabels';
    owner: string;
    repo: string;
    issueNumber: number;
    commentBody?: string;
    labels?: string[];
  }): Promise<{ externalRef: string; output: Record<string, unknown> }> {
    const existing = this.records.get(params.logicalEffectKey);
    if (existing) {
      return {
        externalRef: existing.externalRef,
        output: { ...existing.payload, deduplicatedByFixture: true },
      };
    }

    const repository = `${params.owner}/${params.repo}`;
    this.counter += 1;
    const externalRef =
      params.operation === 'addComment'
        ? `fixture-gh-comment-${this.counter}`
        : `fixture-gh-labels-${repository}#${params.issueNumber}-${this.counter}`;

    if (params.operation === 'addLabels' && params.labels) {
      const issueKey = `${repository}#${params.issueNumber}`;
      let set = this.labelsByIssue.get(issueKey);
      if (!set) {
        set = new Set();
        this.labelsByIssue.set(issueKey, set);
      }
      for (const label of params.labels) set.add(label);
    }

    const output: Record<string, unknown> = {
      fixtureMode: true,
      operation: params.operation,
      repository,
      issueNumber: params.issueNumber,
      externalRef,
      ...(params.operation === 'addComment'
        ? { correlationMarker: `<!-- flowforge-effect:${params.logicalEffectKey} -->` }
        : {
            appliedLabels: Array.from(
              this.labelsByIssue.get(`${repository}#${params.issueNumber}`) ?? [],
            ),
          }),
    };

    this.records.set(params.logicalEffectKey, {
      logicalEffectKey: params.logicalEffectKey,
      connectorKind: 'github',
      action: params.operation,
      target: `${repository}#${params.issueNumber}`,
      externalRef,
      payload: output,
      createdAt: new Date().toISOString(),
    });

    return { externalRef, output };
  }

  async githubLookupEffect(params: {
    logicalEffectKey: string;
    operation: 'addComment' | 'addLabels';
    owner: string;
    repo: string;
    issueNumber: number;
    labels?: string[];
  }): Promise<ReconciliationResult> {
    const record = this.records.get(params.logicalEffectKey);
    const expectedTarget = `${params.owner}/${params.repo}#${params.issueNumber}`;
    if (record && record.target === expectedTarget && record.action === params.operation) {
      return {
        status: 'confirmed',
        externalRef: record.externalRef,
        output: { ...record.payload, reconciled: true },
        note: `Confirmed ${params.operation} on fixture target ${expectedTarget}.`,
      };
    }
    if (params.operation === 'addLabels' && params.labels && params.labels.length > 0) {
      const current = this.labelsByIssue.get(expectedTarget);
      if (current && params.labels.every((l) => current.has(l))) {
        return {
          status: 'confirmed',
          externalRef: `fixture-gh-labels-${expectedTarget}`,
          output: { fixtureMode: true, reconciled: true, appliedLabels: Array.from(current) },
          note: `Confirmed all desired labels already present on ${expectedTarget}.`,
        };
      }
    }
    return {
      status: 'uncertain',
      note: 'No matching effect observed in fixture lookup; treating missing lookup conservatively as uncertain (NEEDS_REVIEW).',
    };
  }

  async slackPost(params: {
    logicalEffectKey: string;
    channel: string;
    text: string;
  }): Promise<{ externalRef: string; output: Record<string, unknown> }> {
    this.counter += 1;
    const externalRef = `fixture-slack-ts-${this.counter}`;
    const output: Record<string, unknown> = {
      fixtureMode: true,
      channel: params.channel,
      externalRef,
      messagePreview: params.text.slice(0, 240),
      deliveredAt: new Date().toISOString(),
    };
    this.records.set(params.logicalEffectKey, {
      logicalEffectKey: params.logicalEffectKey,
      connectorKind: 'slack',
      action: 'slackNotify',
      target: params.channel,
      externalRef,
      payload: output,
      createdAt: new Date().toISOString(),
    });
    return { externalRef, output };
  }

  async slackLookupEffect(): Promise<ReconciliationResult> {
    // Slack cannot reliably prove delivery without provider message-id search; quarantine conservatively.
    return {
      status: 'uncertain',
      note: 'Slack delivery confirmation is ambiguous; quarantined for human review (NEEDS_REVIEW).',
    };
  }

  async httpRequest(params: {
    logicalEffectKey: string;
    method: string;
    url: string;
  }): Promise<{ status: number; externalRef?: string; output: Record<string, unknown> }> {
    this.counter += 1;
    const isWrite = params.method !== 'GET' && params.method !== 'HEAD';
    const externalRef = isWrite ? `fixture-http-${this.counter}` : undefined;
    const output: Record<string, unknown> = {
      fixtureMode: true,
      method: params.method,
      status: 200,
      targetHost: new URL(params.url).hostname,
      ...(externalRef ? { externalRef } : {}),
      data: { ok: true, fixture: true },
    };
    if (isWrite && externalRef) {
      this.records.set(params.logicalEffectKey, {
        logicalEffectKey: params.logicalEffectKey,
        connectorKind: 'http',
        action: `http:${params.method}`,
        target: params.url,
        externalRef,
        payload: output,
        createdAt: new Date().toISOString(),
      });
    }
    return { status: 200, externalRef, output };
  }

  async httpLookupEffect(): Promise<ReconciliationResult> {
    return {
      status: 'uncertain',
      note: 'Arbitrary HTTP side effects cannot be universally reconciled; quarantined for review.',
    };
  }
}
