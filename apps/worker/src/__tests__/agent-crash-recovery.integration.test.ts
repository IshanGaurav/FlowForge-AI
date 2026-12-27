import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowNodeJobPayload } from '@flowforge/contracts';
import { createPrismaClient, createWorkflowRunInTx, type PrismaClient } from '@flowforge/database';
import { computeWorkflowDigest, initializeRunGraph } from '@flowforge/engine';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { OutboxDispatcher } from '../../../scheduler/src/services/outbox-dispatcher.service';
import { RecoveryReconciler } from '../../../scheduler/src/services/recovery-reconciler.service';
import { WorkflowNodeProcessor } from '../workflow-processor';

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const TRIAGE_AGENT_DEF: WorkflowDefinition = {
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'manualTrigger', config: { description: 'Agent crash test' } },
    {
      id: 'triage',
      type: 'aiAgent',
      config: {
        provider: 'mock',
        model: 'flowforge-mock-triage-v1',
        instructions: 'Classify issue using read-only MCP tools and return triage proposal.',
        maxSteps: 5,
        maxToolCalls: 2,
        maxTokens: 6000,
        outputSchema: 'issue_triage',
        mcpServer: 'flowforge-ops',
        allowedTools: ['search_issues', 'get_issue'],
      },
    },
    { id: 'end', type: 'output', config: { label: 'proposal' } },
  ],
  edges: [
    { from: 'start', to: 'triage', port: 'default' },
    { from: 'triage', to: 'end', port: 'default' },
  ],
};

describe('Phase 7 Real Child-Worker Agent Crash Recovery Experiment', () => {
  const logger = createLogger({ service: 'agent-crash-exp', level: 'silent' });
  const testQueueName = `ff-agent-crash-${randomUUID().slice(0, 8)}`;
  const leaseDurationMs = 2500;

  let prisma: PrismaClient;
  let queueConn: Redis;
  let workerConn: Redis;
  let queue: Queue<WorkflowNodeJobPayload>;
  let workspaceId: string;
  let userId: string;

  async function seedRun(label: string) {
    const wf = await prisma.workflow.create({
      data: {
        workspaceId,
        name: `Agent Crash WF (${label})`,
        draftDefinition: TRIAGE_AGENT_DEF as never,
        draftRevision: 1,
        createdByUserId: userId,
      },
    });
    const ver = await prisma.workflowVersion.create({
      data: {
        workspaceId,
        workflowId: wf.id,
        version: 1,
        definition: TRIAGE_AGENT_DEF as never,
        digest: computeWorkflowDigest(TRIAGE_AGENT_DEF),
        publishedByUserId: userId,
      },
    });
    await prisma.workflow.update({ where: { id: wf.id }, data: { activeVersionId: ver.id } });

    const graphInit = initializeRunGraph(TRIAGE_AGENT_DEF);
    const { createdRun } = await prisma.$transaction(async (tx) =>
      createWorkflowRunInTx(tx, {
        workspaceId,
        workflowId: wf.id,
        workflowVersionId: ver.id,
        workflowVersionNumber: 1,
        triggerType: 'MANUAL',
        initiatedByUserId: userId,
        actorType: 'USER',
        input: {
          repository: 'acme-org/flowforge-demo',
          issueNumber: 101,
          title: 'Worker lease timeout investigation',
          body: 'Crash error 500 under load.',
        },
        idempotencyKey: null,
        requestFingerprint: null,
        parentRunId: null,
        triggerNodeId: graphInit.triggerNodeId,
        nodes: graphInit.nodes,
        edges: graphInit.edges,
      }),
    );

    const agentNodeRun = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: createdRun.id, nodeId: 'triage' } },
    });

    return { runId: createdRun.id, agentNodeRunId: agentNodeRun.id };
  }

  async function runCrashScenario(
    mode: 'after_model_checkpoint' | 'after_tool_checkpoint' | 'mid_provider_call',
  ) {
    const scenarioQueueName = `${testQueueName}-${mode}`;
    const scenarioQueue = new Queue<WorkflowNodeJobPayload>(scenarioQueueName, {
      connection: queueConn,
    });
    const { runId, agentNodeRunId } = await seedRun(mode);
    const dispatcher = new OutboxDispatcher({
      prisma,
      queue: scenarioQueue,
      logger,
      queueName: scenarioQueueName,
    });
    const reconciler = new RecoveryReconciler({
      prisma,
      queue: scenarioQueue,
      logger,
      defaultMaxAttempts: 3,
      retryPolicy: {
        maxAttempts: 3,
        baseDelayMs: 0,
        maxDelayMs: 0,
        backoffMultiplier: 1,
        jitterRatio: 0,
        defaultTimeoutMs: 5000,
      },
    });

    // Advance the trigger node (`start`) to SUCCEEDED using a clean helper worker first
    const setupProcessor = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: `setup-${mode}`,
      leaseDurationMs: 5000,
      heartbeatIntervalMs: 2000,
      maxAttempts: 3,
    });
    const startNodeRun = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId, nodeId: 'start' } },
    });
    await setupProcessor.processJob({
      workspaceId,
      runId,
      nodeRunId: startNodeRun.id,
      dispatchGeneration: 1,
    });

    // Now spawn the real child worker to claim `triage` and pause at the target crash point
    const childEntry = resolve(__dirname, '../../dist/agent-crash-child.js');
    const child = fork(childEntry, [], {
      env: {
        ...process.env,
        FF_CRASH_TEST_QUEUE: scenarioQueueName,
        FF_CRASH_TEST_WORKER_ID: `child-${mode}`,
        FF_CRASH_TEST_LEASE_MS: String(leaseDurationMs),
        FF_AGENT_CRASH_MODE: mode,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    let crashPoint:
      | { pid: number; nodeRunId: string; fenceToken: string; stepIndex: number; kind: string }
      | undefined;

    await new Promise<void>((resolveCrash, rejectCrash) => {
      const timer = setTimeout(
        () => rejectCrash(new Error(`Child did not hit crash point (${mode}) within 15s`)),
        15_000,
      );
      child.on('message', (msg: unknown) => {
        const m = msg as { type?: string };
        if (m.type === 'READY') {
          void dispatcher.dispatchBatch(10).catch(rejectCrash);
        }
        if (m.type === 'CRASH_POINT') {
          crashPoint = msg as typeof crashPoint;
          clearTimeout(timer);
          resolveCrash();
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        rejectCrash(err);
      });
      child.on('exit', (code, signal) => {
        if (!crashPoint) {
          clearTimeout(timer);
          rejectCrash(
            new Error(`Child exited early (mode=${mode}, code=${code}, signal=${signal})`),
          );
        }
      });
    });

    expect(crashPoint).toBeDefined();

    // SIGKILL ONLY our dedicated child worker PID
    const killAt = Date.now();
    const childExited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
    child.kill('SIGKILL');
    await childExited;

    // Wait for lease expiration in authoritative PostgreSQL time
    await wait(leaseDurationMs + 300);

    // If mid_provider_call, verify abandoned reservation settles conservatively as SETTLED_UNKNOWN
    let unknownReservationsReconciled = 0;
    if (mode === 'mid_provider_call') {
      unknownReservationsReconciled = await reconciler.reconcileAbandonedUsageReservations(0);
      const midReservations = await prisma.usageReservation.findMany({
        where: { workspaceId, runId },
      });
      expect(midReservations.length).toBeGreaterThanOrEqual(1);
      expect(midReservations[0]!.status).toBe('SETTLED_UNKNOWN');
      expect(midReservations[0]!.actualTotalTokens).toBeNull();
    }

    const survivorProcessor = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: `survivor-${mode}`,
      leaseDurationMs: 10_000,
      heartbeatIntervalMs: 3000,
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
    });
    const survivorWorker = new Worker<WorkflowNodeJobPayload>(
      scenarioQueueName,
      async (job) => survivorProcessor.processJob(job.data),
      { connection: workerConn, concurrency: 2 },
    );
    await survivorWorker.waitUntilReady();

    try {
      const reaped = await reconciler.reapExpiredWorkerLeases(10);
      expect(reaped).toBe(1);

      const deadline = Date.now() + 20_000;
      let finalStatus = 'RUNNING';
      while (Date.now() < deadline) {
        await dispatcher.dispatchBatch(10);
        const r = await prisma.workflowRun.findUniqueOrThrow({ where: { id: runId } });
        finalStatus = r.status;
        if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(finalStatus)) {
          break;
        }
        await wait(80);
      }

      const recoveryDurationMs = Date.now() - killAt;
      expect(finalStatus).toBe('SUCCEEDED');

      // Stale commit carrying old fenceToken MUST be rejected
      const stale = await survivorProcessor.commitFencedResult({
        workspaceId,
        runId,
        nodeRunId: agentNodeRunId,
        nodeId: 'triage',
        attemptNo: 1,
        dispatchGeneration: 1,
        fenceToken: BigInt(crashPoint!.fenceToken),
        workerId: `child-${mode}`,
        maxAttempts: 3,
        result: { output: { corrupted: true }, activePorts: ['default'] },
      });
      expect(stale.status).toBe('stale_rejected');

      const steps = await prisma.agentStep.findMany({
        where: { nodeRunId: agentNodeRunId },
        orderBy: { stepIndex: 'asc' },
      });
      const stepIndices = steps.map((s) => s.stepIndex);
      expect(new Set(stepIndices).size).toBe(stepIndices.length); // No duplicate step_index rows

      const toolSteps = steps.filter((s) => s.kind === 'TOOL_CALL');
      if (mode === 'after_tool_checkpoint') {
        const searchToolSteps = toolSteps.filter((s) => s.toolName === 'search_issues');
        expect(searchToolSteps).toHaveLength(1); // Completed read-only tool step NOT repeated
      }
      if (mode === 'after_model_checkpoint') {
        const step0 = steps.find((s) => s.stepIndex === 0)!;
        expect(step0.status).toBe('COMPLETED');
        expect(step0.fenceToken).toBe(BigInt(crashPoint!.fenceToken)); // Preserved from child, never overwritten
      }

      console.info(
        JSON.stringify({
          experiment: `phase7-agent-crash-${mode}`,
          killedChildPid: crashPoint!.pid,
          leaseDurationMs,
          recoveryDurationMs,
          totalSteps: steps.length,
          toolStepCount: toolSteps.length,
          unknownReservationsReconciled,
          staleCommitRejected: true,
        }),
      );
    } finally {
      await survivorWorker.close();
      await scenarioQueue.obliterate({ force: true }).catch(() => undefined);
      await scenarioQueue.close();
    }
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL!);
    queueConn = new Redis(process.env.VALKEY_URL!, { maxRetriesPerRequest: null });
    workerConn = new Redis(process.env.VALKEY_URL!, { maxRetriesPerRequest: null });
    queue = new Queue<WorkflowNodeJobPayload>(testQueueName, { connection: queueConn });

    const user = await prisma.user.create({
      data: { email: createTestEmail('agent-crash'), passwordHash: 'DISABLED_TEST_HASH' },
    });
    const workspace = await prisma.workspace.create({
      data: { name: 'Agent Crash Exp WS', slug: `agent-crash-${randomUUID().slice(0, 8)}` },
    });
    await prisma.membership.create({
      data: { workspaceId: workspace.id, userId: user.id, role: 'OWNER' },
    });
    userId = user.id;
    workspaceId = workspace.id;
  });

  afterAll(async () => {
    await prisma.usageReservation.deleteMany({ where: { workspaceId } });
    await prisma.workflowRun.deleteMany({ where: { workspaceId } });
    await prisma.workflow.updateMany({ where: { workspaceId }, data: { activeVersionId: null } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    queueConn.disconnect();
    workerConn.disconnect();
    await prisma.$disconnect();
  });

  it('Scenario A: resumes after SIGKILL following durable step-0 MODEL_CALL checkpoint without repeating step 0', async () => {
    await runCrashScenario('after_model_checkpoint');
  });

  it('Scenario B: resumes after SIGKILL following completed MCP TOOL_CALL without repeating the tool call', async () => {
    await runCrashScenario('after_tool_checkpoint');
  });

  it('Scenario C: settles abandoned reservation conservatively as SETTLED_UNKNOWN on crash mid-provider-call', async () => {
    await runCrashScenario('mid_provider_call');
  });
});
