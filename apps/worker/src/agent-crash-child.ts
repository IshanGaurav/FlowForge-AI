import { Worker } from 'bullmq';
import Redis from 'ioredis';
import type { WorkflowNodeJobPayload } from '@flowforge/contracts';
import { createPrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { WorkflowNodeProcessor } from './workflow-processor';

async function main(): Promise<void> {
  const queueName = process.env.FF_CRASH_TEST_QUEUE;
  const workerId = process.env.FF_CRASH_TEST_WORKER_ID ?? 'agent-child-worker';
  const leaseDurationMs = Number(process.env.FF_CRASH_TEST_LEASE_MS ?? '1200');
  const mode = process.env.FF_AGENT_CRASH_MODE ?? 'after_model_checkpoint';

  if (!queueName || !process.env.DATABASE_URL || !process.env.VALKEY_URL) {
    throw new Error('Missing required agent crash experiment environment variables.');
  }

  const logger = createLogger({ service: workerId, level: 'silent' });
  const prisma = createPrismaClient(process.env.DATABASE_URL);
  const connection = new Redis(process.env.VALKEY_URL, { maxRetriesPerRequest: null });

  let signaled = false;

  const processor = new WorkflowNodeProcessor({
    prisma,
    logger,
    workerId,
    leaseDurationMs,
    heartbeatIntervalMs: 60_000, // Suppress renewal so test controls exact expiry timing after SIGKILL
    maxAttempts: 3,
    agentPolicyConfig: {
      aiHostedProvidersEnabled: false,
      ollamaEnabled: false,
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      mcpServerEnabled: true,
      globalQuotaLimits: { maxRequestsPerHour: 1000, maxTokensPerHour: 1_000_000 },
      defaultAgentMaxTokens: 8000,
      defaultCallTimeoutMs: 10_000,
      defaultTotalTimeoutMs: 30_000,
    },
    onAfterAgentStepCheckpoint: async (claim, stepIndex, kind) => {
      if (signaled) return;
      if (
        (mode === 'after_model_checkpoint' && kind === 'MODEL_CALL' && stepIndex === 0) ||
        (mode === 'after_tool_checkpoint' && kind === 'TOOL_CALL')
      ) {
        signaled = true;
        process.send?.({
          type: 'CRASH_POINT',
          mode,
          pid: process.pid,
          workerId,
          nodeRunId: claim.nodeRunId,
          fenceToken: claim.fenceToken.toString(),
          attemptNo: claim.attemptNo,
          stepIndex,
          kind,
        });
        // Hold until parent sends SIGKILL (simulating abrupt power loss / OOM kill)
        await new Promise(() => undefined);
      }
    },
    onBeforeAgentProviderCall: async (claim, stepIndex) => {
      if (signaled) return;
      if (mode === 'mid_provider_call' && stepIndex === 0) {
        signaled = true;
        process.send?.({
          type: 'CRASH_POINT',
          mode,
          pid: process.pid,
          workerId,
          nodeRunId: claim.nodeRunId,
          fenceToken: claim.fenceToken.toString(),
          attemptNo: claim.attemptNo,
          stepIndex,
          kind: 'BEFORE_PROVIDER_CALL',
        });
        await new Promise(() => undefined);
      }
    },
  });

  const worker = new Worker<WorkflowNodeJobPayload>(
    queueName,
    async (job) => processor.processJob(job.data),
    { connection, concurrency: 1 },
  );

  await worker.waitUntilReady();
  process.send?.({ type: 'READY', pid: process.pid, workerId });
}

main().catch((err) => {
  process.stderr.write(`agent-crash-child error: ${String(err)}\n`);
  process.exit(1);
});
