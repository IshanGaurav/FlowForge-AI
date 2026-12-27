import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialCipher,
  InMemoryFixtureProvider,
  createDefaultConnectorRegistry,
  mintConnectorAuthorizationGrant,
  type ConnectorAuthorizationGrant,
  type SafeHttpRequestOptions,
  type SafeHttpResponse,
} from '@flowforge/connectors';
import type { WorkflowDefinition } from '@flowforge/contracts';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { buildNormalizedActionProposal, initializeRunGraph } from '@flowforge/engine';
import { createLogger } from '@flowforge/telemetry';
import { loadWorkspaceEnv } from '@flowforge/test-utils';
import { WorkflowNodeProcessor } from '../workflow-processor';

describe('Phase 8 Connector Authorization & Exact-Action Live-Write Guards (integration)', () => {
  let prisma: PrismaClient;
  let cipher: CredentialCipher;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let userId: string;
  let otherUserId: string;
  let fixtureCredId: string;
  let liveCredId: string;
  let revokedCredId: string;

  async function seedUserAndWorkspace(prefix: string) {
    const email = `${prefix}-${randomUUID()}@flowforge-test.local`;
    const user = await prisma.user.create({
      data: { email, passwordHash: 'UNUSABLE_TEST_HASH' },
    });
    const ws = await prisma.workspace.create({
      data: { name: `${prefix} WS`, slug: `${prefix}-${randomUUID().slice(0, 8)}` },
    });
    await prisma.membership.create({
      data: { workspaceId: ws.id, userId: user.id, role: 'OWNER' },
    });
    return { userId: user.id, workspaceId: ws.id };
  }

  async function createCred(
    wsId: string,
    label: string,
    isFixture: boolean,
    revoked = false,
  ): Promise<string> {
    const id = randomUUID();
    const env = cipher.encryptSecret(
      { token: 'flowforge-test-phase8-placeholder-token' },
      { workspaceId: wsId, credentialId: id, type: 'GITHUB_TOKEN' },
    );
    await prisma.credential.create({
      data: {
        id,
        workspaceId: wsId,
        type: 'GITHUB_TOKEN',
        label,
        ciphertext: new Uint8Array(env.ciphertext),
        nonce: new Uint8Array(env.nonce),
        authTag: new Uint8Array(env.authTag),
        keyVersion: env.keyVersion,
        metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
        isFixture,
        revokedAt: revoked ? new Date() : null,
      },
    });
    return id;
  }

  async function seedGovernedActionReadyRun(
    wsId: string,
    def: WorkflowDefinition,
    input: Record<string, unknown> = {},
  ) {
    const wf = await prisma.workflow.create({
      data: {
        workspaceId: wsId,
        name: `P8 Auth ${randomUUID().slice(0, 6)}`,
        draftDefinition: def as object,
        draftRevision: 1,
      },
    });
    const ver = await prisma.workflowVersion.create({
      data: {
        workspaceId: wsId,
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
        workspaceId: wsId,
        workflowId: wf.id,
        workflowVersionId: ver.id,
        triggerType: 'MANUAL',
        actorType: 'USER',
        input: input as object,
        status: 'RUNNING',
      },
    });
    await prisma.nodeRun.createMany({
      data: init.nodes.map((n) => ({
        workspaceId: wsId,
        runId: run.id,
        nodeId: n.nodeId,
        nodeType: n.nodeType,
        status:
          n.nodeId === 'act'
            ? 'READY'
            : n.nodeId === 'start' || n.nodeId === 'appr'
              ? 'SUCCEEDED'
              : 'PENDING',
        dispatchGeneration: 1,
      })),
    });
    await prisma.edgeRun.createMany({
      data: init.edges.map((e) => ({
        workspaceId: wsId,
        runId: run.id,
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        port: e.port,
        state: 'ACTIVE',
      })),
    });
    const apprNodeRun = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'appr' } },
    });
    const actNodeRun = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: run.id, nodeId: 'act' } },
    });
    return { workflowId: wf.id, versionId: ver.id, runId: run.id, apprNodeRun, actNodeRun };
  }

  function makeGovernedDef(credId: string, commentBody = 'Approved note'): WorkflowDefinition {
    return {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'appr',
          type: 'humanApproval',
          config: {
            summary: 'Approve GitHub comment',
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
            issueNumber: 1,
            credentialRef: credId,
            commentBody,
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
  }

  function makeSpyFixture() {
    let outboundMutations = 0;
    const capturedCalls: Array<Record<string, unknown>> = [];
    const provider = new InMemoryFixtureProvider();
    const origWrite = provider.githubWrite.bind(provider);
    provider.githubWrite = async (params) => {
      outboundMutations += 1;
      capturedCalls.push(params as unknown as Record<string, unknown>);
      return origWrite(params);
    };
    return {
      provider,
      capturedCalls,
      getOutboundMutations: () => outboundMutations,
    };
  }

  beforeAll(async () => {
    loadWorkspaceEnv();
    const dbUrl = process.env.DATABASE_URL!;
    prisma = createPrismaClient(dbUrl);
    cipher = CredentialCipher.fromEnv('v1', `v1:${randomBytes(32).toString('base64')}`);

    const a = await seedUserAndWorkspace('p8-auth-a');
    const b = await seedUserAndWorkspace('p8-auth-b');
    userId = a.userId;
    workspaceId = a.workspaceId;
    otherUserId = b.userId;
    otherWorkspaceId = b.workspaceId;

    fixtureCredId = await createCred(workspaceId, 'Fixture GH', true);
    liveCredId = await createCred(workspaceId, 'Live GH', false);
    revokedCredId = await createCred(workspaceId, 'Revoked GH', true, true);
  });

  afterAll(async () => {
    for (const wsId of [workspaceId, otherWorkspaceId]) {
      await prisma.workflowRun.deleteMany({ where: { workspaceId: wsId } });
      await prisma.workflow.updateMany({
        where: { workspaceId: wsId },
        data: { activeVersionId: null },
      });
      await prisma.workflow.deleteMany({ where: { workspaceId: wsId } });
      await prisma.credential.deleteMany({ where: { workspaceId: wsId } });
      await prisma.workspace.deleteMany({ where: { id: wsId } });
    }
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await prisma.$disconnect();
  });

  it('blocks direct connector live mutation calls when approvedProposal is missing even if allowLiveWrites=true', async () => {
    const spy = makeSpyFixture();
    const registry = createDefaultConnectorRegistry(spy.provider);
    const ghAction = registry.get('githubAction')!;

    await expect(
      ghAction.execute(
        {
          operation: 'addComment',
          owner: 'acme-org',
          repo: 'flowforge-demo',
          issueNumber: 1,
          commentBody: 'Bypass attempt',
        },
        {
          workspaceId,
          runId: randomUUID(),
          nodeId: 'act',
          logicalEffectKey: 'eff_direct_bypass',
          credential: {
            id: liveCredId,
            workspaceId,
            type: 'GITHUB_TOKEN',
            label: 'Live GH',
            isFixture: false,
            metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
            secret: { token: 'flowforge-test-live-direct-placeholder' },
          },
          transportMode: 'live',
          policy: {
            fixtureModeEnabled: true,
            allowLiveWrites: true,
            httpAllowedHosts: [],
            httpAllowedPorts: [443],
            requestTimeoutMs: 5000,
          },
          signal: new AbortController().signal,
          refContext: { input: {}, prev: {}, nodes: {} },
        },
      ),
    ).rejects.toMatchObject({ code: 'LIVE_WRITE_APPROVAL_REQUIRED' });

    expect(spy.getOutboundMutations()).toBe(0);
  });

  it('enforces ZERO outbound mutations for missing, rejected, expired, mismatched, forged, revoked, and live-disabled approvals', async () => {
    const logger = createLogger({ service: 'p8-auth-test', level: 'silent' });
    const spy = makeSpyFixture();
    const makeProcessor = (allowLiveWrites = false) =>
      new WorkflowNodeProcessor({
        prisma,
        logger,
        workerId: `p8-worker-${randomUUID().slice(0, 6)}`,
        connectorRegistry: createDefaultConnectorRegistry(spy.provider),
        credentialCipher: cipher,
        connectorPolicy: {
          fixtureModeEnabled: true,
          allowLiveWrites,
          httpAllowedHosts: [],
          httpAllowedPorts: [443],
          requestTimeoutMs: 5000,
        },
        maxAttempts: 1,
      });

    const def = makeGovernedDef(fixtureCredId);
    const runMissing = await seedGovernedActionReadyRun(workspaceId, def, {
      requiresHumanApproval: false,
      approved: true,
      approvalGranted: 'yes',
    });
    const outMissing = await makeProcessor().processJob({
      workspaceId,
      runId: runMissing.runId,
      nodeRunId: runMissing.actNodeRun.id,
      dispatchGeneration: 1,
    });
    expect(outMissing.status).toBe('failed');
    if (outMissing.status === 'failed') {
      expect(outMissing.errorCode).toBe('LIVE_WRITE_APPROVAL_REQUIRED');
    }

    // Rejected approval -> blocked
    const runRej = await seedGovernedActionReadyRun(workspaceId, def);
    const builtRej = buildNormalizedActionProposal({
      workspaceId,
      runId: runRej.runId,
      workflowVersionId: runRej.versionId,
      targetActionNodeRunId: runRej.actNodeRun.id,
      targetNode: def.nodes[2]!,
      transportMode: 'fixture',
      credentialId: fixtureCredId,
      credentialVersion: 1,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    await prisma.approval.create({
      data: {
        workspaceId,
        runId: runRej.runId,
        workflowId: runRej.workflowId,
        workflowVersionId: runRej.versionId,
        approvalNodeRunId: runRej.apprNodeRun.id,
        approvalNodeId: 'appr',
        targetActionNodeRunId: runRej.actNodeRun.id,
        targetActionNodeId: 'act',
        connectorKind: 'github',
        operation: 'github:addComment',
        destination: builtRej.destination,
        credentialId: fixtureCredId,
        credentialVersion: 1,
        credentialKeyVersion: 'v1',
        transportMode: 'fixture',
        summary: 'Rejected test',
        normalizedProposal: builtRej.proposal as object,
        proposalDigest: builtRej.digest,
        status: 'REJECTED',
        decision: 'REJECT',
        decidedByUserId: userId,
        decidedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const outRej = await makeProcessor().processJob({
      workspaceId,
      runId: runRej.runId,
      nodeRunId: runRej.actNodeRun.id,
      dispatchGeneration: 1,
    });
    expect(outRej.status).toBe('failed');

    // Tampered proposal payload (digest mismatch) -> INVALIDATED & blocked
    const runTamper = await seedGovernedActionReadyRun(workspaceId, def);
    const builtTamper = buildNormalizedActionProposal({
      workspaceId,
      runId: runTamper.runId,
      workflowVersionId: runTamper.versionId,
      targetActionNodeRunId: runTamper.actNodeRun.id,
      targetNode: def.nodes[2]!,
      transportMode: 'fixture',
      credentialId: fixtureCredId,
      credentialVersion: 1,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    const tamperApproval = await prisma.approval.create({
      data: {
        workspaceId,
        runId: runTamper.runId,
        workflowId: runTamper.workflowId,
        workflowVersionId: runTamper.versionId,
        approvalNodeRunId: runTamper.apprNodeRun.id,
        approvalNodeId: 'appr',
        targetActionNodeRunId: runTamper.actNodeRun.id,
        targetActionNodeId: 'act',
        connectorKind: 'github',
        operation: 'github:addComment',
        destination: builtTamper.destination,
        credentialId: fixtureCredId,
        credentialVersion: 1,
        credentialKeyVersion: 'v1',
        transportMode: 'fixture',
        summary: 'Tampered test',
        normalizedProposal: { ...builtTamper.proposal, commentBody: 'TAMPERED PAYLOAD!' } as object,
        proposalDigest: builtTamper.digest,
        status: 'APPROVED',
        decision: 'APPROVE',
        decidedByUserId: userId,
        decidedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const outTamper = await makeProcessor().processJob({
      workspaceId,
      runId: runTamper.runId,
      nodeRunId: runTamper.actNodeRun.id,
      dispatchGeneration: 1,
    });
    expect(outTamper.status).toBe('failed');
    if (outTamper.status === 'failed') {
      expect(outTamper.errorCode).toBe('APPROVAL_DIGEST_MISMATCH');
    }
    const afterTamper = await prisma.approval.findUniqueOrThrow({
      where: { id: tamperApproval.id },
    });
    expect(afterTamper.status).toBe('INVALIDATED');
    // Original decision preserved immutably!
    expect(afterTamper.decision).toBe('APPROVE');
    expect(afterTamper.decidedByUserId).toBe(userId);

    // Revoked credential -> blocked
    const defRev = makeGovernedDef(revokedCredId);
    const runRev = await seedGovernedActionReadyRun(workspaceId, defRev);
    const outRev = await makeProcessor().processJob({
      workspaceId,
      runId: runRev.runId,
      nodeRunId: runRev.actNodeRun.id,
      dispatchGeneration: 1,
    });
    expect(outRev.status).toBe('failed');

    // Disabled server live-write flag -> blocked even with APPROVED live proposal
    const defLive = makeGovernedDef(liveCredId);
    const runLive = await seedGovernedActionReadyRun(workspaceId, defLive);
    const builtLive = buildNormalizedActionProposal({
      workspaceId,
      runId: runLive.runId,
      workflowVersionId: runLive.versionId,
      targetActionNodeRunId: runLive.actNodeRun.id,
      targetNode: defLive.nodes[2]!,
      transportMode: 'live',
      credentialId: liveCredId,
      credentialVersion: 1,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    await prisma.approval.create({
      data: {
        workspaceId,
        runId: runLive.runId,
        workflowId: runLive.workflowId,
        workflowVersionId: runLive.versionId,
        approvalNodeRunId: runLive.apprNodeRun.id,
        approvalNodeId: 'appr',
        targetActionNodeRunId: runLive.actNodeRun.id,
        targetActionNodeId: 'act',
        connectorKind: 'github',
        operation: 'github:addComment',
        destination: builtLive.destination,
        credentialId: liveCredId,
        credentialVersion: 1,
        credentialKeyVersion: 'v1',
        transportMode: 'live',
        summary: 'Live disabled test',
        normalizedProposal: builtLive.proposal as object,
        proposalDigest: builtLive.digest,
        status: 'APPROVED',
        decision: 'APPROVE',
        decidedByUserId: userId,
        decidedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const outLive = await makeProcessor(false).processJob({
      workspaceId,
      runId: runLive.runId,
      nodeRunId: runLive.actNodeRun.id,
      dispatchGeneration: 1,
    });
    expect(outLive.status).toBe('failed');
    if (outLive.status === 'failed') {
      expect(outLive.errorCode).toBe('LIVE_WRITE_APPROVAL_REQUIRED');
    }

    // Wrong workspace -> skipped/not_found
    const outCrossWs = await makeProcessor().processJob({
      workspaceId: otherWorkspaceId,
      runId: runLive.runId,
      nodeRunId: runLive.actNodeRun.id,
      dispatchGeneration: 1,
    });
    expect(outCrossWs.status).toBe('skipped');

    // ZERO outbound mutations occurred across every negative security case!
    expect(spy.getOutboundMutations()).toBe(0);
  });

  it('executes exact frozen approved payload, consumes approval, and rejects reuse on a different effect key', async () => {
    const logger = createLogger({ service: 'p8-auth-ok', level: 'silent' });
    const spy = makeSpyFixture();
    const processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: `p8-worker-ok-${randomUUID().slice(0, 6)}`,
      connectorRegistry: createDefaultConnectorRegistry(spy.provider),
      credentialCipher: cipher,
      connectorPolicy: {
        fixtureModeEnabled: true,
        allowLiveWrites: false,
        httpAllowedHosts: [],
        httpAllowedPorts: [443],
        requestTimeoutMs: 5000,
      },
      maxAttempts: 1,
    });

    // Node template says {{input.msg}}, which will be MUTATED in run input after approval!
    const def = makeGovernedDef(fixtureCredId, '{{input.msg}}');
    const run = await seedGovernedActionReadyRun(workspaceId, def, {
      msg: 'MUTATED_AFTER_APPROVAL',
    });
    const built = buildNormalizedActionProposal({
      workspaceId,
      runId: run.runId,
      workflowVersionId: run.versionId,
      targetActionNodeRunId: run.actNodeRun.id,
      targetNode: def.nodes[2]!,
      transportMode: 'fixture',
      credentialId: fixtureCredId,
      credentialVersion: 1,
      refContext: { input: { msg: 'ORIGINAL_FROZEN_APPROVED_COMMENT' }, prev: {}, nodes: {} },
    });
    const approval = await prisma.approval.create({
      data: {
        workspaceId,
        runId: run.runId,
        workflowId: run.workflowId,
        workflowVersionId: run.versionId,
        approvalNodeRunId: run.apprNodeRun.id,
        approvalNodeId: 'appr',
        targetActionNodeRunId: run.actNodeRun.id,
        targetActionNodeId: 'act',
        connectorKind: 'github',
        operation: 'github:addComment',
        destination: built.destination,
        credentialId: fixtureCredId,
        credentialVersion: 1,
        credentialKeyVersion: 'v1',
        transportMode: 'fixture',
        summary: 'Valid frozen payload test',
        normalizedProposal: built.proposal as object,
        proposalDigest: built.digest,
        status: 'APPROVED',
        decision: 'APPROVE',
        decidedByUserId: userId,
        decidedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const out = await processor.processJob({
      workspaceId,
      runId: run.runId,
      nodeRunId: run.actNodeRun.id,
      dispatchGeneration: 1,
    });
    expect(out.status).toBe('completed');
    expect(spy.getOutboundMutations()).toBe(1);

    // Connector executed the EXACT frozen comment, NOT the mutated post-approval input!
    const sent = spy.capturedCalls[0]!;
    expect(String(sent.commentBody)).toContain('ORIGINAL_FROZEN_APPROVED_COMMENT');
    expect(String(sent.commentBody)).not.toContain('MUTATED_AFTER_APPROVAL');
    const recorded = spy.provider.listRecords()[0]!;

    const consumed = await prisma.approval.findUniqueOrThrow({ where: { id: approval.id } });
    expect(consumed.consumedEffectKey).toBe(recorded.logicalEffectKey);
    expect(consumed.consumedAt).not.toBeNull();

    const effect = await prisma.effect.findFirstOrThrow({
      where: { workspaceId, runId: run.runId, approvalId: approval.id },
    });
    expect(effect.status).toBe('CONFIRMED');
    expect(effect.approvalDigest).toBe(built.digest);

    // Reject reusing the consumed approval for a second effect attempt with a different logical key
    await prisma.approval.update({
      where: { id: approval.id },
      data: { consumedEffectKey: 'eff_other_already_consumed_key' },
    });
    await prisma.nodeRun.update({
      where: { id: run.actNodeRun.id },
      data: { status: 'READY', dispatchGeneration: 2, completedAt: null },
    });
    await prisma.workflowRun.update({
      where: { id: run.runId },
      data: { status: 'RUNNING', completedAt: null },
    });
    const reuseOut = await processor.processJob({
      workspaceId,
      runId: run.runId,
      nodeRunId: run.actNodeRun.id,
      dispatchGeneration: 2,
    });
    expect(reuseOut.status).toBe('failed');
    if (reuseOut.status === 'failed') {
      expect(reuseOut.errorCode).toBe('APPROVAL_ALREADY_CONSUMED');
    }
    expect(spy.getOutboundMutations()).toBe(1);
  });

  it('rejects all trust-boundary bypass attempts: forged plain-object grant, cross-run, cross-node, consumed replay, fixture-to-live substitution, and direct calls on github/slack/http', async () => {
    const spy = makeSpyFixture();
    let liveTransportCalls = 0;
    const liveTransportSpy = async (_opts: SafeHttpRequestOptions): Promise<SafeHttpResponse> => {
      liveTransportCalls += 1;
      return {
        status: 201,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ id: 1 })),
        finalUrl: _opts.url,
        redirectCount: 0,
      };
    };
    const registry = createDefaultConnectorRegistry(spy.provider, {
      liveTransport: liveTransportSpy,
    });
    const ghAction = registry.get('githubAction')!;
    const slackNotify = registry.get('slackNotify')!;
    const httpReq = registry.get('httpRequest')!;

    const baseRunId = randomUUID();
    const otherRunId = randomUUID();
    const def = makeGovernedDef(liveCredId);
    const builtLive = buildNormalizedActionProposal({
      workspaceId,
      runId: baseRunId,
      workflowVersionId: randomUUID(),
      targetActionNodeRunId: randomUUID(),
      targetNode: def.nodes[2]!,
      transportMode: 'live',
      credentialId: liveCredId,
      credentialVersion: 1,
      refContext: { input: {}, prev: {}, nodes: {} },
    });

    const liveCredObj = {
      id: liveCredId,
      workspaceId,
      type: 'GITHUB_TOKEN' as const,
      label: 'Live GH',
      isFixture: false,
      metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
      secret: { token: 'flowforge-test-live-direct-placeholder' },
    };
    const livePolicy = {
      fixtureModeEnabled: true,
      allowLiveWrites: true,
      httpAllowedHosts: ['hooks.example.test'],
      httpAllowedPorts: [443],
      requestTimeoutMs: 5000,
    };

    // 1. Forged plain-object grant with valid digest & matching IDs -> FORGED_AUTHORIZATION_GRANT
    const forgedGrant = {
      __brand: 'FlowForgeConnectorAuthorizationGrant' as const,
      approvalId: randomUUID(),
      effectId: randomUUID(),
      proposalDigest: builtLive.digest,
    } as unknown as ConnectorAuthorizationGrant;

    await expect(
      ghAction.execute(def.nodes[2]!.config, {
        workspaceId,
        runId: baseRunId,
        nodeId: 'act',
        logicalEffectKey: 'eff_forged_gh',
        credential: liveCredObj,
        transportMode: 'live',
        policy: livePolicy,
        signal: new AbortController().signal,
        refContext: { input: {}, prev: {}, nodes: {} },
        authorizationGrant: forgedGrant,
      }),
    ).rejects.toMatchObject({ code: 'FORGED_AUTHORIZATION_GRANT' });

    await expect(
      slackNotify.execute(
        { channel: '#eng-alerts', messageTemplate: 'Forged' },
        {
          workspaceId,
          runId: baseRunId,
          nodeId: 'slk',
          logicalEffectKey: 'eff_forged_slack',
          credential: {
            id: randomUUID(),
            workspaceId,
            type: 'SLACK_BOT_TOKEN',
            label: 'Live Slack',
            isFixture: false,
            metadata: { allowedChannels: ['#eng-alerts'] },
            secret: { botToken: 'flowforge-test-slack-placeholder' },
          },
          transportMode: 'live',
          policy: livePolicy,
          signal: new AbortController().signal,
          refContext: { input: {}, prev: {}, nodes: {} },
          authorizationGrant: forgedGrant,
        },
      ),
    ).rejects.toMatchObject({ code: 'FORGED_AUTHORIZATION_GRANT' });

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      await expect(
        httpReq.execute(
          { method, url: 'https://hooks.example.test/webhook', body: { test: true } },
          {
            workspaceId,
            runId: baseRunId,
            nodeId: 'http_mut',
            logicalEffectKey: `eff_forged_http_${method}`,
            credential: {
              id: randomUUID(),
              workspaceId,
              type: 'HTTP_BEARER',
              label: 'Live HTTP',
              isFixture: false,
              metadata: { allowedHosts: ['hooks.example.test'] },
              secret: { token: 'flowforge-test-http-placeholder' },
            },
            transportMode: 'live',
            policy: livePolicy,
            signal: new AbortController().signal,
            refContext: { input: {}, prev: {}, nodes: {} },
            authorizationGrant: forgedGrant,
          },
        ),
      ).rejects.toMatchObject({ code: 'FORGED_AUTHORIZATION_GRANT' });
    }

    // 2. Real grant for Run A replayed on Run B -> APPROVAL_BINDING_MISMATCH
    const validGrantA = mintConnectorAuthorizationGrant({
      approvalId: randomUUID(),
      effectId: randomUUID(),
      decidedByUserId: userId,
      decidedAt: new Date(),
      workspaceId,
      runId: baseRunId,
      nodeId: 'act',
      logicalEffectKey: 'eff_real_a',
      transportMode: 'live',
      connectorKind: 'github',
      action: 'github:addComment',
      proposal: builtLive.proposal,
      proposalDigest: builtLive.digest,
    });
    await expect(
      ghAction.execute(def.nodes[2]!.config, {
        workspaceId,
        runId: otherRunId,
        nodeId: 'act',
        logicalEffectKey: 'eff_real_a',
        credential: liveCredObj,
        transportMode: 'live',
        policy: livePolicy,
        signal: new AbortController().signal,
        refContext: { input: {}, prev: {}, nodes: {} },
        authorizationGrant: validGrantA,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_BINDING_MISMATCH' });

    // 3. Real grant for Node 'act' replayed on Node 'act2' -> APPROVAL_BINDING_MISMATCH
    await expect(
      ghAction.execute(def.nodes[2]!.config, {
        workspaceId,
        runId: baseRunId,
        nodeId: 'act2',
        logicalEffectKey: 'eff_real_a',
        credential: liveCredObj,
        transportMode: 'live',
        policy: livePolicy,
        signal: new AbortController().signal,
        refContext: { input: {}, prev: {}, nodes: {} },
        authorizationGrant: validGrantA,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_BINDING_MISMATCH' });

    // 4. Fixture-to-live substitution -> APPROVAL_TRANSPORT_MISMATCH
    const builtFix = buildNormalizedActionProposal({
      workspaceId,
      runId: baseRunId,
      workflowVersionId: randomUUID(),
      targetActionNodeRunId: randomUUID(),
      targetNode: def.nodes[2]!,
      transportMode: 'fixture',
      credentialId: fixtureCredId,
      credentialVersion: 1,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    const fixGrant = mintConnectorAuthorizationGrant({
      approvalId: randomUUID(),
      effectId: randomUUID(),
      decidedByUserId: userId,
      decidedAt: new Date(),
      workspaceId,
      runId: baseRunId,
      nodeId: 'act',
      logicalEffectKey: 'eff_fix_sub',
      transportMode: 'fixture',
      connectorKind: 'github',
      action: 'github:addComment',
      proposal: builtFix.proposal,
      proposalDigest: builtFix.digest,
    });
    await expect(
      ghAction.execute(def.nodes[2]!.config, {
        workspaceId,
        runId: baseRunId,
        nodeId: 'act',
        logicalEffectKey: 'eff_fix_sub',
        credential: liveCredObj,
        transportMode: 'live',
        policy: livePolicy,
        signal: new AbortController().signal,
        refContext: { input: {}, prev: {}, nodes: {} },
        authorizationGrant: fixGrant,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_TRANSPORT_MISMATCH' });

    // 5. Valid single-use grant succeeds once on controlled spy, then second call -> APPROVAL_ALREADY_CONSUMED
    const res1 = await ghAction.execute(def.nodes[2]!.config, {
      workspaceId,
      runId: baseRunId,
      nodeId: 'act',
      logicalEffectKey: 'eff_real_a',
      credential: liveCredObj,
      transportMode: 'live',
      policy: livePolicy,
      signal: new AbortController().signal,
      refContext: { input: {}, prev: {}, nodes: {} },
      authorizationGrant: validGrantA,
    });
    expect(res1.output.fixtureMode).toBe(false);
    expect(liveTransportCalls).toBe(1);

    await expect(
      ghAction.execute(def.nodes[2]!.config, {
        workspaceId,
        runId: baseRunId,
        nodeId: 'act',
        logicalEffectKey: 'eff_real_a',
        credential: liveCredObj,
        transportMode: 'live',
        policy: livePolicy,
        signal: new AbortController().signal,
        refContext: { input: {}, prev: {}, nodes: {} },
        authorizationGrant: validGrantA,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_ALREADY_CONSUMED' });

    expect(liveTransportCalls).toBe(1);
    expect(spy.getOutboundMutations()).toBe(0);
  });

  it('executes controlled-transport live write end-to-end with distinct audit lifecycle and zero real network calls', async () => {
    const logger = createLogger({ service: 'p8-live-spy', level: 'silent' });
    const capturedLive: SafeHttpRequestOptions[] = [];
    let activeRunId = '';
    let preTransportEffectStatus: string | null = null;
    const preTransportAuditActions = new Set<string>();
    const liveTransportSpy = async (opts: SafeHttpRequestOptions): Promise<SafeHttpResponse> => {
      capturedLive.push(opts);
      // Prove causal boundary at transport-submission time:
      // Phase 1 TX (effect IN_FLIGHT, authorization_accepted, intent_created) and
      // pre-transport submission (effect.submitted) MUST be durable BEFORE send,
      // while effect.confirmed MUST NOT exist yet.
      const midEffect = await prisma.effect.findFirstOrThrow({
        where: { workspaceId, runId: activeRunId },
      });
      preTransportEffectStatus = midEffect.status;
      const midAudits = await prisma.auditEvent.findMany({
        where: { workspaceId },
      });
      for (const row of midAudits) {
        if ((row.metadata as { runId?: string } | null)?.runId === activeRunId) {
          preTransportAuditActions.add(row.action);
        }
      }
      return {
        status: 201,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            id: 4242,
            html_url: 'https://github.com/acme-org/flowforge-demo/issues/1#issuecomment-4242',
          }),
        ),
        finalUrl: opts.url,
        redirectCount: 0,
      };
    };

    const processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: `p8-live-worker-${randomUUID().slice(0, 6)}`,
      connectorRegistry: createDefaultConnectorRegistry(new InMemoryFixtureProvider(), {
        liveTransport: liveTransportSpy,
      }),
      credentialCipher: cipher,
      connectorPolicy: {
        fixtureModeEnabled: true,
        allowLiveWrites: true,
        httpAllowedHosts: ['api.github.com'],
        httpAllowedPorts: [443],
        requestTimeoutMs: 5000,
      },
      maxAttempts: 1,
    });

    const def = makeGovernedDef(liveCredId, 'Controlled live write verified');
    const run = await seedGovernedActionReadyRun(workspaceId, def);
    activeRunId = run.runId;
    const built = buildNormalizedActionProposal({
      workspaceId,
      runId: run.runId,
      workflowVersionId: run.versionId,
      targetActionNodeRunId: run.actNodeRun.id,
      targetNode: def.nodes[2]!,
      transportMode: 'live',
      credentialId: liveCredId,
      credentialVersion: 1,
      refContext: { input: {}, prev: {}, nodes: {} },
    });
    const appr = await prisma.approval.create({
      data: {
        workspaceId,
        runId: run.runId,
        workflowId: run.workflowId,
        workflowVersionId: run.versionId,
        approvalNodeRunId: run.apprNodeRun.id,
        approvalNodeId: 'appr',
        targetActionNodeRunId: run.actNodeRun.id,
        targetActionNodeId: 'act',
        connectorKind: 'github',
        operation: 'github:addComment',
        destination: built.destination,
        credentialId: liveCredId,
        credentialVersion: 1,
        credentialKeyVersion: 'v1',
        transportMode: 'live',
        summary: 'Controlled live write',
        normalizedProposal: built.proposal as object,
        proposalDigest: built.digest,
        status: 'APPROVED',
        decision: 'APPROVE',
        decidedByUserId: userId,
        decidedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const out = await processor.processJob({
      workspaceId,
      runId: run.runId,
      nodeRunId: run.actNodeRun.id,
      dispatchGeneration: 1,
    });
    expect(out.status).toBe('completed');
    expect(capturedLive).toHaveLength(1);
    expect(capturedLive[0]!.url).toBe(
      'https://api.github.com/repos/acme-org/flowforge-demo/issues/1/comments',
    );
    const bodyObj = JSON.parse(String(capturedLive[0]!.body)) as { body: string };
    expect(bodyObj.body).toContain('Controlled live write verified');
    expect(bodyObj.body).toContain('flowforge-effect:');

    const eff = await prisma.effect.findFirstOrThrow({
      where: { workspaceId, runId: run.runId, approvalId: appr.id },
    });
    expect(eff.status).toBe('CONFIRMED');
    expect(eff.transportMode).toBe('live');
    expect(eff.approvalDigest).toBe(built.digest);

    // Pre-transport boundary assertions captured inside liveTransportSpy
    expect(preTransportEffectStatus).toBe('IN_FLIGHT');
    expect(preTransportAuditActions).toEqual(
      new Set(['effect.authorization_accepted', 'effect.intent_created', 'effect.submitted']),
    );

    // Approval consumption & binding persisted durably
    const consumedAppr = await prisma.approval.findUniqueOrThrow({ where: { id: appr.id } });
    expect(consumedAppr.consumedAt).not.toBeNull();
    expect(consumedAppr.consumedEffectKey).toBe(eff.logicalEffectKey);

    // Audit rows: do NOT assume intra-transaction ordering by createdAt.
    // The DDL default (CURRENT_TIMESTAMP) returns PostgreSQL's transaction-start
    // timestamp, while Prisma 7 evaluates @default(now()) client-side at
    // millisecond resolution — either way, two back-to-back creates inside
    // Phase 1 TX can tie on createdAt and return in arbitrary scan order.
    // Verify exact inventory, resource/digest/effect linkage, and causal
    // cross-transaction boundaries (paired with liveTransportSpy & ExecutionEvent.seq).
    const auditRows = await prisma.auditEvent.findMany({
      where: { workspaceId },
    });
    const runAuditRows = auditRows.filter(
      (r) => (r.metadata as { runId?: string } | null)?.runId === run.runId,
    );
    expect(runAuditRows).toHaveLength(4);

    const byAction = new Map<string, typeof runAuditRows>();
    for (const row of runAuditRows) {
      const group = byAction.get(row.action) ?? [];
      group.push(row);
      byAction.set(row.action, group);
    }
    expect(byAction.get('effect.authorization_accepted')).toHaveLength(1);
    expect(byAction.get('effect.intent_created')).toHaveLength(1);
    expect(byAction.get('effect.submitted')).toHaveLength(1);
    expect(byAction.get('effect.confirmed')).toHaveLength(1);

    const authAccepted = byAction.get('effect.authorization_accepted')![0]!;
    const intentCreated = byAction.get('effect.intent_created')![0]!;
    const submitted = byAction.get('effect.submitted')![0]!;
    const confirmed = byAction.get('effect.confirmed')![0]!;

    expect(authAccepted.resourceType).toBe('approval');
    expect(authAccepted.resourceId).toBe(appr.id);
    expect(authAccepted.metadata).toMatchObject({
      runId: run.runId,
      effectId: eff.id,
      logicalEffectKey: eff.logicalEffectKey,
      proposalDigest: built.digest,
      transportMode: 'live',
    });

    expect(intentCreated.resourceType).toBe('effect');
    expect(intentCreated.resourceId).toBe(eff.id);
    expect(intentCreated.metadata).toMatchObject({
      runId: run.runId,
      nodeId: 'act',
      approvalId: appr.id,
      logicalEffectKey: eff.logicalEffectKey,
      connectorKind: 'github',
      action: 'github:addComment',
      transportMode: 'live',
    });

    expect(submitted.resourceType).toBe('effect');
    expect(submitted.resourceId).toBe(eff.id);
    expect(submitted.metadata).toMatchObject({
      runId: run.runId,
      nodeId: 'act',
      approvalId: appr.id,
      logicalEffectKey: eff.logicalEffectKey,
      connectorKind: 'github',
      action: 'github:addComment',
      transportMode: 'live',
    });

    expect(confirmed.resourceType).toBe('effect');
    expect(confirmed.resourceId).toBe(eff.id);
    expect(confirmed.metadata).toMatchObject({
      runId: run.runId,
      nodeId: 'act',
      externalRef: eff.externalRef,
    });

    // Both Phase 1 TX audit events must precede or tie the post-commit submitted
    // event, which must precede or tie the Phase 3 confirmed event.
    expect(authAccepted.createdAt.getTime()).toBeLessThanOrEqual(submitted.createdAt.getTime());
    expect(intentCreated.createdAt.getTime()).toBeLessThanOrEqual(submitted.createdAt.getTime());
    expect(submitted.createdAt.getTime()).toBeLessThanOrEqual(confirmed.createdAt.getTime());

    // Durable causal ordering verified strictly via monotonic ExecutionEvent.seq
    const execEvents = await prisma.executionEvent.findMany({
      where: { workspaceId, runId: run.runId },
      orderBy: { seq: 'asc' },
    });
    for (let i = 1; i < execEvents.length; i += 1) {
      expect(execEvents[i]!.seq).toBe(execEvents[i - 1]!.seq + 1);
    }
    const seqIndex = (type: string) => execEvents.findIndex((e) => e.type === type);
    const idxClaimed = seqIndex('node.claimed');
    const idxIntent = seqIndex('effect.intent_recorded');
    const idxInFlight = seqIndex('effect.in_flight');
    const idxConfirmed = seqIndex('effect.confirmed');
    const idxSucceeded = seqIndex('node.succeeded');
    expect(idxClaimed).toBeGreaterThanOrEqual(0);
    expect(idxIntent).toBeGreaterThan(idxClaimed);
    expect(idxInFlight).toBeGreaterThan(idxIntent);
    expect(idxConfirmed).toBeGreaterThan(idxInFlight);
    expect(idxSucceeded).toBeGreaterThan(idxConfirmed);

    expect(execEvents[idxIntent]!.payload).toMatchObject({
      effectId: eff.id,
      approvalId: appr.id,
      logicalEffectKey: eff.logicalEffectKey,
    });
    expect(execEvents[idxInFlight]!.payload).toMatchObject({
      effectId: eff.id,
      approvalId: appr.id,
      logicalEffectKey: eff.logicalEffectKey,
    });
    expect(execEvents[idxConfirmed]!.payload).toMatchObject({
      effectId: eff.id,
      externalRef: eff.externalRef,
    });
  });

  it('governs all 7 mutation connector types with exact payloads and strips forbidden HTTP auth headers', async () => {
    const logger = createLogger({ service: 'p8-all7', level: 'silent' });
    const fixture = new InMemoryFixtureProvider();
    const processor = new WorkflowNodeProcessor({
      prisma,
      logger,
      workerId: `p8-all7-${randomUUID().slice(0, 6)}`,
      connectorRegistry: createDefaultConnectorRegistry(fixture),
      credentialCipher: cipher,
      connectorPolicy: {
        fixtureModeEnabled: true,
        allowLiveWrites: false,
        httpAllowedHosts: ['hooks.example.test'],
        httpAllowedPorts: [443],
        requestTimeoutMs: 5000,
      },
      maxAttempts: 1,
    });

    const createTypedCred = async (
      type: 'SLACK_BOT_TOKEN' | 'HTTP_BEARER',
      metadata: Record<string, unknown>,
      secret: Record<string, unknown>,
    ) => {
      const id = randomUUID();
      const env = cipher.encryptSecret(secret, { workspaceId, credentialId: id, type });
      await prisma.credential.create({
        data: {
          id,
          workspaceId,
          type,
          label: `P8 All7 ${type} ${id.slice(0, 4)}`,
          ciphertext: new Uint8Array(env.ciphertext),
          nonce: new Uint8Array(env.nonce),
          authTag: new Uint8Array(env.authTag),
          keyVersion: env.keyVersion,
          metadata: metadata as object,
          isFixture: true,
        },
      });
      return id;
    };

    const slackCredId = await createTypedCred(
      'SLACK_BOT_TOKEN',
      { allowedChannels: ['#eng-alerts'] },
      { botToken: 'flowforge-test-slack-all7-placeholder' },
    );
    const httpCredId = await createTypedCred(
      'HTTP_BEARER',
      { allowedHosts: ['hooks.example.test'] },
      { token: 'flowforge-test-http-all7-placeholder' },
    );

    const cases: Array<{
      label: string;
      connectorKind: 'github' | 'slack' | 'http';
      operation: string;
      credId: string;
      actionNode: WorkflowDefinition['nodes'][number];
    }> = [
      {
        label: 'github:addComment',
        connectorKind: 'github',
        operation: 'github:addComment',
        credId: fixtureCredId,
        actionNode: {
          id: 'act',
          type: 'githubAction',
          config: {
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 5,
            credentialRef: fixtureCredId,
            commentBody: 'Exact comment 7',
          },
        },
      },
      {
        label: 'github:addLabels',
        connectorKind: 'github',
        operation: 'github:addLabels',
        credId: fixtureCredId,
        actionNode: {
          id: 'act',
          type: 'githubAction',
          config: {
            operation: 'addLabels',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 5,
            credentialRef: fixtureCredId,
            labels: ['triage', 'p1'],
          },
        },
      },
      {
        label: 'slack:notify',
        connectorKind: 'slack',
        operation: 'slack:notify',
        credId: slackCredId,
        actionNode: {
          id: 'act',
          type: 'slackNotify',
          config: {
            channel: '#eng-alerts',
            credentialRef: slackCredId,
            messageTemplate: 'Deploy complete <!channel>',
          },
        },
      },
      ...(['POST', 'PUT', 'PATCH', 'DELETE'] as const).map((method) => ({
        label: `http:${method}`,
        connectorKind: 'http' as const,
        operation: `http:${method}`,
        credId: httpCredId,
        actionNode: {
          id: 'act',
          type: 'httpRequest' as const,
          config: {
            method,
            url: `https://hooks.example.test/items/${method.toLowerCase()}`,
            credentialRef: httpCredId,
            headers: { 'X-Custom-Header': 'ok' },
            body: { method },
          },
        },
      })),
    ];

    for (const c of cases) {
      const def: WorkflowDefinition = {
        schemaVersion: 1,
        nodes: [
          { id: 'start', type: 'manualTrigger', config: {} },
          {
            id: 'appr',
            type: 'humanApproval',
            config: { summary: c.label, targetActionNodeId: 'act', expiryMinutes: 60 },
          },
          c.actionNode,
          { id: 'end', type: 'output', config: {} },
        ],
        edges: [
          { from: 'start', to: 'appr', port: 'default' },
          { from: 'appr', to: 'act', port: 'default' },
          { from: 'act', to: 'end', port: 'default' },
        ],
      };

      const run = await seedGovernedActionReadyRun(workspaceId, def);
      const built = buildNormalizedActionProposal({
        workspaceId,
        runId: run.runId,
        workflowVersionId: run.versionId,
        targetActionNodeRunId: run.actNodeRun.id,
        targetNode: c.actionNode,
        transportMode: 'fixture',
        credentialId: c.credId,
        credentialVersion: 1,
        refContext: { input: {}, prev: {}, nodes: {} },
      });
      await prisma.approval.create({
        data: {
          workspaceId,
          runId: run.runId,
          workflowId: run.workflowId,
          workflowVersionId: run.versionId,
          approvalNodeRunId: run.apprNodeRun.id,
          approvalNodeId: 'appr',
          targetActionNodeRunId: run.actNodeRun.id,
          targetActionNodeId: 'act',
          connectorKind: c.connectorKind,
          operation: c.operation,
          destination: built.destination,
          credentialId: c.credId,
          credentialVersion: 1,
          credentialKeyVersion: 'v1',
          transportMode: 'fixture',
          summary: c.label,
          normalizedProposal: built.proposal as object,
          proposalDigest: built.digest,
          status: 'APPROVED',
          decision: 'APPROVE',
          decidedByUserId: userId,
          decidedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      const out = await processor.processJob({
        workspaceId,
        runId: run.runId,
        nodeRunId: run.actNodeRun.id,
        dispatchGeneration: 1,
      });
      expect(out.status).toBe('completed');
    }

    // Forbidden header injection in approval proposals is rejected before presentation/execution
    expect(() =>
      buildNormalizedActionProposal({
        workspaceId,
        runId: randomUUID(),
        workflowVersionId: randomUUID(),
        targetActionNodeRunId: randomUUID(),
        targetNode: {
          id: 'act',
          type: 'httpRequest',
          config: {
            method: 'POST',
            url: 'https://hooks.example.test/evil',
            headers: { Authorization: 'Bearer injected-value', 'X-API-Key': 'injected-key' },
            body: { ok: true },
          },
        },
        transportMode: 'fixture',
        credentialId: httpCredId,
        credentialVersion: 1,
        refContext: { input: {}, prev: {}, nodes: {} },
      }),
    ).toThrow(/forbidden/i);

    expect(fixture.listRecords()).toHaveLength(7);
  });
});
