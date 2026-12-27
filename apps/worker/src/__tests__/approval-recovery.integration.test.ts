import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialCipher,
  InMemoryFixtureProvider,
  createDefaultConnectorRegistry,
} from '@flowforge/connectors';
import type { WorkflowDefinition, WorkflowNodeJobPayload } from '@flowforge/contracts';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { buildNormalizedActionProposal, initializeRunGraph } from '@flowforge/engine';
import { createLogger } from '@flowforge/telemetry';
import { loadWorkspaceEnv } from '@flowforge/test-utils';
import { RecoveryReconciler } from '../../../scheduler/src/services/recovery-reconciler.service';
import { WorkflowNodeProcessor } from '../workflow-processor';

function runChild(args: string[]): Promise<{ stdout: string; code: number | null; pid: number }> {
  const childPath = resolve(__dirname, '..', 'approval-crash-child.ts');
  const child = spawn(process.execPath, ['--import', 'tsx', childPath, ...args], {
    cwd: resolve(__dirname, '..', '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  return new Promise((resolveDone) => {
    child.on('exit', (code) => resolveDone({ stdout, code, pid: child.pid ?? 0 }));
  });
}

describe('Phase 8 Durable Approval Pause/Resume & Real Child-Worker Crash Experiment', () => {
  let prisma: PrismaClient;
  let redis: Redis;
  let cipher: CredentialCipher;
  let keyVersion: string;
  let keysEnv: string;
  let userId: string;
  let workspaceId: string;
  let ghCredId: string;

  beforeAll(async () => {
    loadWorkspaceEnv();
    keyVersion = 'v1';
    keysEnv = `v1:${randomBytes(32).toString('base64')}`;
    cipher = CredentialCipher.fromEnv(keyVersion, keysEnv);
    prisma = createPrismaClient(process.env.DATABASE_URL!);
    redis = new Redis(process.env.VALKEY_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: null,
    });

    const user = await prisma.user.create({
      data: { email: `p8-crash-${randomUUID()}@flowforge-test.local`, passwordHash: 'UNUSABLE' },
    });
    const ws = await prisma.workspace.create({
      data: { name: 'P8 Crash WS', slug: `p8-crash-${randomUUID().slice(0, 8)}` },
    });
    await prisma.membership.create({
      data: { workspaceId: ws.id, userId: user.id, role: 'OWNER' },
    });
    userId = user.id;
    workspaceId = ws.id;

    ghCredId = randomUUID();
    const env = cipher.encryptSecret(
      { token: 'flowforge-test-phase8-crash-token' },
      { workspaceId, credentialId: ghCredId, type: 'GITHUB_TOKEN' },
    );
    await prisma.credential.create({
      data: {
        id: ghCredId,
        workspaceId,
        type: 'GITHUB_TOKEN',
        label: 'P8 Crash GH Fixture',
        ciphertext: new Uint8Array(env.ciphertext),
        nonce: new Uint8Array(env.nonce),
        authTag: new Uint8Array(env.authTag),
        keyVersion: env.keyVersion,
        metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
        isFixture: true,
      },
    });
  });

  afterAll(async () => {
    await prisma.workflowRun.deleteMany({ where: { workspaceId } });
    await prisma.workflow.updateMany({ where: { workspaceId }, data: { activeVersionId: null } });
    await prisma.workflow.deleteMany({ where: { workspaceId } });
    await prisma.credential.deleteMany({ where: { workspaceId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    redis?.disconnect();
    await prisma.$disconnect();
  });

  async function seedGovernedRun() {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'appr',
          type: 'humanApproval',
          config: {
            summary: 'Crash test approval',
            targetActionNodeId: 'act',
            expiryMinutes: 60,
          },
        },
        {
          id: 'act',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 5,
            credentialRef: ghCredId,
            commentBody: 'Durable approved comment',
          },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'appr', port: 'default' },
        { from: 'appr', to: 'act', port: 'default' },
        { from: 'act', to: 'end', port: 'default' },
      ],
    };
    const wf = await prisma.workflow.create({
      data: {
        workspaceId,
        name: `P8 Crash ${randomUUID().slice(0, 6)}`,
        draftDefinition: def as object,
        draftRevision: 1,
      },
    });
    const ver = await prisma.workflowVersion.create({
      data: {
        workspaceId,
        workflowId: wf.id,
        version: 1,
        definition: def as object,
        digest: randomBytes(32).toString('hex'),
      },
    });
    await prisma.workflow.update({ where: { id: wf.id }, data: { activeVersionId: ver.id } });
    const init = initializeRunGraph(def);
    const run = await prisma.workflowRun.create({
      data: {
        workspaceId,
        workflowId: wf.id,
        workflowVersionId: ver.id,
        triggerType: 'MANUAL',
        actorType: 'USER',
        input: {},
        status: 'RUNNING',
      },
    });
    await prisma.nodeRun.createMany({
      data: init.nodes.map((n) => ({
        workspaceId,
        runId: run.id,
        nodeId: n.nodeId,
        nodeType: n.nodeType,
        status: n.nodeId === 'start' ? 'SUCCEEDED' : n.nodeId === 'appr' ? 'READY' : 'PENDING',
        dispatchGeneration: 1,
      })),
    });
    await prisma.edgeRun.createMany({
      data: init.edges.map((e) => ({
        workspaceId,
        runId: run.id,
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        port: e.port,
        state: e.fromNodeId === 'start' ? 'ACTIVE' : 'UNRESOLVED',
      })),
    });
    return { wf, ver, def, run };
  }

  it('Scenario D1 & D2: worker exits while approval is pending (zero lease held), survives restart, duplicate dispatch cannot duplicate effect', async () => {
    const { run } = await seedGovernedRun();
    const apprNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'appr' } },
    });

    const t0 = Date.now();
    const child1 = await runChild([
      'pause',
      workspaceId,
      run.id,
      apprNode.id,
      '1',
      keyVersion,
      keysEnv,
    ]);
    expect(child1.code).toBe(0);
    const pausedMs = Date.now() - t0;

    // Verify ZERO worker lease held while awaiting human decision
    const pausedNode = await prisma.nodeRun.findUniqueOrThrow({ where: { id: apprNode.id } });
    expect(pausedNode.status).toBe('WAITING_APPROVAL');
    expect(pausedNode.leaseOwner).toBeNull();
    expect(pausedNode.leaseUntil).toBeNull();

    const approval = await prisma.approval.findFirstOrThrow({ where: { runId: run.id } });
    expect(approval.status).toBe('PENDING');

    // Simulate human approval committed while NO worker is alive
    await prisma.approval.update({
      where: { id: approval.id },
      data: {
        status: 'APPROVED',
        decision: 'APPROVE',
        decidedByUserId: userId,
        decidedAt: new Date(),
      },
    });
    await prisma.nodeRun.update({
      where: { id: apprNode.id },
      data: { status: 'SUCCEEDED', completedAt: new Date() },
    });
    const actNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'act' } },
    });
    await prisma.nodeRun.update({ where: { id: actNode.id }, data: { status: 'READY' } });
    await prisma.edgeRun.updateMany({
      where: { runId: run.id, fromNodeId: 'appr', toNodeId: 'act' },
      data: { state: 'ACTIVE', resolvedAt: new Date() },
    });
    await prisma.workflowRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });

    // Fresh child worker 2 resumes approved action + duplicate dispatch returns skipped!
    const tResume = Date.now();
    const child2 = await runChild([
      'resume',
      workspaceId,
      run.id,
      actNode.id,
      '1',
      keyVersion,
      keysEnv,
    ]);
    expect(child2.code).toBe(0);
    const resumeMs = Date.now() - tResume;

    const dupChild = await runChild([
      'resume',
      workspaceId,
      run.id,
      actNode.id,
      '1',
      keyVersion,
      keysEnv,
    ]);
    expect(dupChild.code).toBe(0);
    expect(dupChild.stdout).toContain('skipped');

    const effects = await prisma.effect.findMany({ where: { workspaceId, runId: run.id } });
    expect(effects).toHaveLength(1);
    expect(effects[0]!.status).toBe('CONFIRMED');
    expect(effects[0]!.approvalId).toBe(approval.id);

    console.log(
      JSON.stringify({
        experiment: 'phase8-approval-pause-resume-d1-d2',
        worker1Pid: child1.pid,
        worker2Pid: child2.pid,
        pauseDurationMs: pausedMs,
        resumeDurationMs: resumeMs,
        leaseHeldWhilePaused: false,
        effectCount: effects.length,
        duplicateDispatchSkipped: true,
      }),
    );
  });

  it('Scenario D3: SIGKILL after approved submission preserves effect reconciliation semantics and rejects stale commit', async () => {
    const { wf, ver, def, run } = await seedGovernedRun();
    const apprNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'appr' } },
    });
    const actNode = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'act' } },
    });

    const built = buildNormalizedActionProposal({
      workspaceId,
      runId: run.id,
      workflowVersionId: ver.id,
      targetActionNodeRunId: actNode.id,
      targetNode: def.nodes[2]!,
      transportMode: 'fixture',
      credentialId: ghCredId,
      credentialVersion: 1,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    await prisma.approval.create({
      data: {
        workspaceId,
        runId: run.id,
        workflowId: wf.id,
        workflowVersionId: ver.id,
        approvalNodeRunId: apprNode.id,
        approvalNodeId: 'appr',
        targetActionNodeRunId: actNode.id,
        targetActionNodeId: 'act',
        connectorKind: 'github',
        operation: 'github:addComment',
        destination: built.destination,
        credentialId: ghCredId,
        credentialVersion: 1,
        credentialKeyVersion: 'v1',
        transportMode: 'fixture',
        summary: 'D3 crash test',
        normalizedProposal: built.proposal as object,
        proposalDigest: built.digest,
        status: 'APPROVED',
        decision: 'APPROVE',
        decidedByUserId: userId,
        decidedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.nodeRun.update({ where: { id: apprNode.id }, data: { status: 'SUCCEEDED' } });
    await prisma.nodeRun.update({ where: { id: actNode.id }, data: { status: 'READY' } });

    const childPath = resolve(__dirname, '..', 'approval-crash-child.ts');
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        childPath,
        'crash_after_send',
        workspaceId,
        run.id,
        actNode.id,
        '1',
        keyVersion,
        keysEnv,
      ],
      { cwd: resolve(__dirname, '..', '..'), stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
    );

    const ready = await new Promise<{ pid: number; fenceToken: string; effectId: string }>(
      (resReady, rejReady) => {
        let buf = '';
        child.stdout.on('data', (chunk) => {
          buf += String(chunk);
          const lines = buf.split(/\r?\n/);
          for (const line of lines) {
            if (line.includes('READY_FOR_KILL')) {
              resReady(JSON.parse(line));
              return;
            }
          }
        });
        child.on('exit', (code) => rejReady(new Error(`Child exited early with code ${code}`)));
      },
    );

    const killTime = Date.now();
    child.kill('SIGKILL');
    await new Promise((r) => child.on('exit', () => r(undefined)));

    // Expire lease & run scheduler recovery (reconciles IN_FLIGHT -> NEEDS_REVIEW since child had isolated fixture memory!)
    await prisma.$executeRaw`UPDATE "node_runs" SET "lease_until" = NOW() - INTERVAL '1 second' WHERE "id" = ${actNode.id}::uuid`;
    const qName = `ff-p8-d3-${randomUUID().slice(0, 8)}`;
    const queue = new Queue<WorkflowNodeJobPayload>(qName, { connection: redis });
    const logger = createLogger({ service: 'p8-d3-recon', level: 'silent' });
    const reconciler = new RecoveryReconciler({
      prisma,
      queue,
      logger,
      connectorRegistry: createDefaultConnectorRegistry(new InMemoryFixtureProvider()),
      credentialCipher: cipher,
    });
    await reconciler.reapExpiredWorkerLeases(10);
    const recoveryMs = Date.now() - killTime;

    const effAfter = await prisma.effect.findUniqueOrThrow({ where: { id: ready.effectId } });
    expect(effAfter.status).toBe('NEEDS_REVIEW');

    // Stale commit carrying killed worker's old fence token MUST be rejected
    const staleProc = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: `crash-child-crash_after_send-${ready.pid}`,
    });
    const staleRes = await staleProc.commitFencedResult({
      workspaceId,
      runId: run.id,
      nodeRunId: actNode.id,
      nodeId: 'act',
      attemptNo: 1,
      dispatchGeneration: 1,
      fenceToken: BigInt(ready.fenceToken),
      workerId: `crash-child-crash_after_send-${ready.pid}`,
      maxAttempts: 2,
      result: { output: { stale: true }, activePorts: ['default'] },
    });
    expect(staleRes.status).toBe('stale_rejected');

    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();

    console.log(
      JSON.stringify({
        experiment: 'phase8-approval-crash-after-send-d3',
        killedChildPid: ready.pid,
        recoveryDurationMs: recoveryMs,
        effectStatusAfterRecovery: effAfter.status,
        staleCommitRejected: staleRes.status === 'stale_rejected',
      }),
    );
  });
});
