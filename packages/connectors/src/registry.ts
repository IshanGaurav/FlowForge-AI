import { createHash } from 'node:crypto';
import type { NodeType } from '@flowforge/contracts';
import { canonicalizeJson } from '@flowforge/engine';
import { InMemoryFixtureProvider } from './fixture/in-memory-fixture-provider';
import { createGitHubActionConnector, createGitHubReadConnector } from './github/github-connector';
import { createHttpRequestConnector } from './http/http-connector';
import type { executeSsrfProtectedRequest } from './http/ssrf-policy';
import { createSlackNotifyConnector } from './slack/slack-connector';
import type { ConnectorDescriptor, FixtureProviderClient } from './types';

/**
 * Computes a stable logical effect key tied to run/node/operation identity.
 * Remains strictly invariant across queue redeliveries, retries, worker restarts,
 * lease recoveries, and dispatch generation increments.
 */
export function computeLogicalEffectKey(params: {
  readonly runId: string;
  readonly nodeRunId: string;
  readonly action: string;
  readonly discriminator?: string;
}): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        runId: params.runId,
        nodeRunId: params.nodeRunId,
        action: params.action,
        discriminator: params.discriminator ?? '',
      }),
    )
    .digest('hex')
    .slice(0, 32);
  return `eff_${hash}`;
}

/**
 * Computes a canonical SHA-256 request digest binding an effect key to the exact
 * intended target and action payload. Rejects conflicting reuse of the same key.
 */
export function computeEffectRequestDigest(params: {
  readonly connectorKind: string;
  readonly action: string;
  readonly target: Record<string, unknown>;
}): string {
  return createHash('sha256').update(canonicalizeJson(params)).digest('hex');
}

export class ConnectorRegistry {
  private readonly connectors = new Map<NodeType, ConnectorDescriptor>();
  readonly fixtureProvider: FixtureProviderClient;

  constructor(fixtureProvider?: FixtureProviderClient) {
    this.fixtureProvider = fixtureProvider ?? new InMemoryFixtureProvider();
  }

  register(descriptor: ConnectorDescriptor): this {
    this.connectors.set(descriptor.nodeType, descriptor);
    return this;
  }

  get(nodeType: NodeType): ConnectorDescriptor | undefined {
    return this.connectors.get(nodeType);
  }

  has(nodeType: NodeType): boolean {
    return this.connectors.has(nodeType);
  }

  listRegisteredTypes(): NodeType[] {
    return Array.from(this.connectors.keys()).sort();
  }
}

export interface DefaultConnectorRegistryOptions {
  readonly liveTransport?: typeof executeSsrfProtectedRequest;
}

export function createDefaultConnectorRegistry(
  fixtureProvider?: FixtureProviderClient,
  options?: DefaultConnectorRegistryOptions,
): ConnectorRegistry {
  const fixture = fixtureProvider ?? new InMemoryFixtureProvider();
  const liveTransport = options?.liveTransport;
  return new ConnectorRegistry(fixture)
    .register(createGitHubReadConnector(fixture))
    .register(createGitHubActionConnector(fixture, liveTransport))
    .register(createSlackNotifyConnector(fixture, liveTransport))
    .register(createHttpRequestConnector(fixture, liveTransport));
}
