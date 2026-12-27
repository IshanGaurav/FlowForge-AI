import type {
  CredentialMetadata,
  CredentialType,
  NodeType,
  WorkspaceId,
} from '@flowforge/contracts';
import type { DataReferenceContext } from '@flowforge/engine';
import type { ConnectorAuthorizationGrant } from './authorization-grant';

export type ConnectorTransportMode = 'live' | 'fixture';

export interface ResolvedCredential {
  readonly id: string;
  readonly workspaceId: string;
  readonly type: CredentialType;
  readonly label: string;
  readonly isFixture: boolean;
  readonly metadata: CredentialMetadata;
  readonly secret: Record<string, unknown>;
}

export interface ConnectorPolicy {
  readonly fixtureModeEnabled: boolean;
  readonly allowLiveWrites: boolean;
  readonly httpAllowedHosts: readonly string[];
  readonly httpAllowedPorts: readonly number[];
  readonly requestTimeoutMs: number;
}

export interface EffectRequest {
  readonly workspaceId: WorkspaceId;
  readonly logicalEffectKey: string;
  readonly connectorKind: 'github' | 'slack' | 'http';
  readonly action: string;
  readonly transportMode: ConnectorTransportMode;
  readonly requestDigest: string;
  readonly payload: Record<string, unknown>;
  readonly credential?: ResolvedCredential;
  readonly signal?: AbortSignal;
}

export interface EffectResult {
  readonly status: 'succeeded' | 'failed' | 'uncertain';
  readonly externalRef?: string;
  readonly output?: Record<string, unknown>;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface ReconciliationResult {
  readonly status: 'confirmed' | 'not_found' | 'uncertain';
  readonly externalRef?: string;
  readonly output?: Record<string, unknown>;
  readonly note: string;
}

export interface EffectAdapter {
  execute(effect: EffectRequest): Promise<EffectResult>;
  reconcile(effect: EffectRequest): Promise<ReconciliationResult>;
}

export interface ConnectorExecutionContext {
  readonly workspaceId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly logicalEffectKey: string;
  readonly credential?: ResolvedCredential;
  readonly transportMode: ConnectorTransportMode;
  readonly policy: ConnectorPolicy;
  readonly signal: AbortSignal;
  readonly refContext: DataReferenceContext;
  /**
   * Non-forgeable, single-use authorization grant minted strictly after a persisted
   * database approval record passes transactional verification and is bound to an
   * `Effect` intent. REQUIRED for all live external mutations.
   */
  readonly authorizationGrant?: ConnectorAuthorizationGrant;
}

export interface ConnectorExecutionOutput {
  readonly output: Record<string, unknown>;
  readonly externalRef?: string;
}

export interface ConnectorDescriptor {
  readonly nodeType: Extract<
    NodeType,
    'githubRead' | 'githubAction' | 'slackNotify' | 'httpRequest'
  >;
  readonly connectorKind: 'github' | 'slack' | 'http';
  readonly requiredCredentialTypes: readonly CredentialType[];
  readonly isSideEffecting: (config: Record<string, unknown>) => boolean;
  readonly getActionName: (config: Record<string, unknown>) => string;
  execute(
    config: Record<string, unknown>,
    ctx: ConnectorExecutionContext,
  ): Promise<ConnectorExecutionOutput>;
  reconcile?(
    config: Record<string, unknown>,
    ctx: ConnectorExecutionContext,
  ): Promise<ReconciliationResult>;
}

/**
 * Deterministic fixture provider contract injected ONLY by server/test runtimes —
 * never controllable via arbitrary URLs inside user workflow JSON.
 */
export interface FixtureProviderRecord {
  readonly logicalEffectKey: string;
  readonly connectorKind: 'github' | 'slack' | 'http';
  readonly action: string;
  readonly target: string;
  readonly externalRef: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface FixtureProviderClient {
  githubRead(params: {
    operation: string;
    owner: string;
    repo: string;
    issueNumber?: number;
    ref?: string;
    state?: string;
    limit?: number;
  }): Promise<Record<string, unknown>>;
  githubWrite(params: {
    logicalEffectKey: string;
    operation: 'addComment' | 'addLabels';
    owner: string;
    repo: string;
    issueNumber: number;
    commentBody?: string;
    labels?: string[];
  }): Promise<{ externalRef: string; output: Record<string, unknown> }>;
  githubLookupEffect(params: {
    logicalEffectKey: string;
    operation: 'addComment' | 'addLabels';
    owner: string;
    repo: string;
    issueNumber: number;
    labels?: string[];
  }): Promise<ReconciliationResult>;
  slackPost(params: {
    logicalEffectKey: string;
    channel: string;
    text: string;
  }): Promise<{ externalRef: string; output: Record<string, unknown> }>;
  slackLookupEffect(params: {
    logicalEffectKey: string;
    channel: string;
  }): Promise<ReconciliationResult>;
  httpRequest(params: {
    logicalEffectKey: string;
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
  }): Promise<{ status: number; externalRef?: string; output: Record<string, unknown> }>;
  httpLookupEffect(params: {
    logicalEffectKey: string;
    method: string;
    url: string;
  }): Promise<ReconciliationResult>;
}
