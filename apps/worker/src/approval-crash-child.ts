import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { CredentialCipher, createDefaultConnectorRegistry } from '@flowforge/connectors';
import { createPrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { WorkflowNodeProcessor } from './workflow-processor';

function loadRootEnv(): void {
  for (const c of [resolve(process.cwd(), '.env'), resolve(__dirname, '..', '..', '..', '.env')]) {
    if (existsSync(c)) {
      dotenv.config({ path: c, override: false, quiet: true });
      break;
    }
  }
}

async function main(): Promise<void> {
  loadRootEnv();
  const [, , mode, workspaceId, runId, nodeRunId, genStr, keyVersion, keysEnv] = process.argv;
  if (!mode || !workspaceId || !runId || !nodeRunId || !genStr) {
    process.exit(2);
  }

  const prisma = createPrismaClient(process.env.DATABASE_URL!);
  const logger = createLogger({ service: 'approval-crash-child', level: 'silent' });
  const cipher = keysEnv && keyVersion ? CredentialCipher.fromEnv(keyVersion, keysEnv) : null;

  const processor = new WorkflowNodeProcessor({
    prisma,
    logger,
    workerId: `crash-child-${mode}-${process.pid}`,
    connectorRegistry: createDefaultConnectorRegistry(),
    credentialCipher: cipher,
    leaseDurationMs: 2500,
    heartbeatIntervalMs: 500,
    maxAttempts: 2,
    onAfterEffectSentBeforeCommit:
      mode === 'crash_after_send'
        ? async (claim, effectId) => {
            process.stdout.write(
              `${JSON.stringify({
                event: 'READY_FOR_KILL',
                mode,
                pid: process.pid,
                fenceToken: claim.fenceToken.toString(),
                effectId,
              })}\n`,
            );
            await new Promise((r) => setTimeout(r, 30_000));
          }
        : undefined,
  });

  const outcome = await processor.processJob({
    workspaceId,
    runId,
    nodeRunId,
    dispatchGeneration: Number(genStr),
  });

  process.stdout.write(`${JSON.stringify({ event: 'COMPLETED', outcome })}\n`);
  await prisma.$disconnect();
}

void main();
