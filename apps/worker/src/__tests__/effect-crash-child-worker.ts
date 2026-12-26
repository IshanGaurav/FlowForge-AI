import { createPrismaClient } from '@flowforge/database';
import {
  CredentialCipher,
  createDefaultConnectorRegistry,
  type FixtureProviderClient,
  type ReconciliationResult,
} from '@flowforge/connectors';
import { createLogger } from '@flowforge/telemetry';
import { WorkflowNodeProcessor } from '../workflow-processor';

interface ChildConfig {
  databaseUrl: string;
  encryptionKeyVersion: string;
  encryptionKeys: string;
  fixtureServerUrl: string;
  workspaceId: string;
  runId: string;
  nodeRunId: string;
  dispatchGeneration: number;
  leaseDurationMs: number;
  workerId: string;
}

function createHttpFixtureClient(baseUrl: string): FixtureProviderClient {
  return {
    async githubRead() {
      return { fixtureMode: true };
    },
    async githubWrite(params) {
      const res = await fetch(`${baseUrl}/github/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as { externalRef: string; output: Record<string, unknown> };
    },
    async githubLookupEffect(params) {
      const res = await fetch(
        `${baseUrl}/github/comments?logicalEffectKey=${encodeURIComponent(params.logicalEffectKey)}`,
      );
      return (await res.json()) as ReconciliationResult;
    },
    async slackPost(params) {
      const res = await fetch(`${baseUrl}/slack/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as { externalRef: string; output: Record<string, unknown> };
    },
    async slackLookupEffect(params) {
      const res = await fetch(
        `${baseUrl}/slack/messages?logicalEffectKey=${encodeURIComponent(params.logicalEffectKey)}`,
      );
      return (await res.json()) as ReconciliationResult;
    },
    async httpRequest() {
      return { status: 200, output: { fixtureMode: true } };
    },
    async httpLookupEffect() {
      return { status: 'uncertain', note: 'unused' };
    },
  };
}

async function run(): Promise<void> {
  const raw = process.argv[2];
  if (!raw) throw new Error('Missing child config JSON argument');
  const cfg = JSON.parse(raw) as ChildConfig;

  const prisma = createPrismaClient(cfg.databaseUrl);
  const logger = createLogger({ service: 'effect-crash-child', level: 'silent' });
  const cipher = CredentialCipher.fromEnv(cfg.encryptionKeyVersion, cfg.encryptionKeys);
  const registry = createDefaultConnectorRegistry(createHttpFixtureClient(cfg.fixtureServerUrl));

  const processor = new WorkflowNodeProcessor({
    prisma,
    logger,
    workerId: cfg.workerId,
    connectorRegistry: registry,
    credentialCipher: cipher,
    leaseDurationMs: cfg.leaseDurationMs,
    heartbeatIntervalMs: 60_000, // pause heartbeats so test deterministically crashes before commit
    connectorPolicy: {
      fixtureModeEnabled: true,
      allowLiveWrites: false,
      httpAllowedHosts: [],
      httpAllowedPorts: [443],
      requestTimeoutMs: 5000,
    },
    onAfterEffectSentBeforeCommit: async (claim, effectId) => {
      process.send?.({
        type: 'EFFECT_SENT_BEFORE_COMMIT',
        effectId,
        nodeId: claim.nodeId,
        nodeRunId: claim.nodeRunId,
        fenceToken: claim.fenceToken.toString(),
        workerId: cfg.workerId,
      });
      // Wait forever until parent sends SIGKILL.
      await new Promise(() => undefined);
    },
  });

  await processor.processJob({
    workspaceId: cfg.workspaceId,
    runId: cfg.runId,
    nodeRunId: cfg.nodeRunId,
    dispatchGeneration: cfg.dispatchGeneration,
  });

  await prisma.$disconnect();
}

run().catch((err) => {
  process.send?.({ type: 'ERROR', message: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
