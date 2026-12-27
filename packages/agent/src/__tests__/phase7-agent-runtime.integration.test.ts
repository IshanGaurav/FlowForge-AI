import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WORKFLOW_TEMPLATES, type WorkflowDefinition } from '@flowforge/contracts';
import { createPrismaClient, createWorkflowRunInTx, type PrismaClient } from '@flowforge/database';
import { computeWorkflowDigest, initializeRunGraph } from '@flowforge/engine';
import { loadWorkspaceEnv } from '@flowforge/test-utils';
import { DurableAgentRunner } from '../runtime/durable-agent-runner';

describe('Phase 7 Durable Agent Runner, MCP Tools & Security (integration)', () => {
  let prisma: PrismaClient;
  const workspaceIds: string[] = [];

  async function seedAgentRun(
    definition: WorkflowDefinition,
    input: Record<string, unknown>,
  ): Promise<{
    workspaceId: string;
    runId: string;
    nodeRunId: string;
    nodeId: string;
    node: WorkflowDefinition['nodes'][number];
    fenceToken: bigint;
    workerId: string;
  }> {
    const ws = await prisma.workspace.create({
      data: {
        name: 'P7 Agent Runtime WS',
        slug: `p7-agent-${randomUUID().slice(0, 8)}`,
      },
    });
    workspaceIds.push(ws.id);

    const wf = await prisma.workflow.create({
      data: {
        workspaceId: ws.id,
        name: 'Agent Test WF',
        draftDefinition: definition as never,
      },
    });
    const ver = await prisma.workflowVersion.create({
      data: {
        workspaceId: ws.id,
        workflowId: wf.id,
        version: 1,
        definition: definition as never,
        digest: computeWorkflowDigest(definition),
      },
    });

    const graphInit = initializeRunGraph(definition);
    const workerId = `test-worker-${randomUUID().slice(0, 8)}`;

    const { createdRun } = await prisma.$transaction(async (tx) =>
      createWorkflowRunInTx(tx, {
        workspaceId: ws.id,
        workflowId: wf.id,
        workflowVersionId: ver.id,
        workflowVersionNumber: 1,
        triggerType: 'MANUAL',
        actorType: 'USER',
        input,
        idempotencyKey: null,
        requestFingerprint: null,
        parentRunId: null,
        triggerNodeId: graphInit.triggerNodeId,
        nodes: graphInit.nodes,
        edges: graphInit.edges,
      }),
    );

    const agentNodeDef = definition.nodes.find((n) => n.type === 'aiAgent')!;
    const agentNodeRun = await prisma.nodeRun.findUniqueOrThrow({
      where: { runId_nodeId: { runId: createdRun.id, nodeId: agentNodeDef.id } },
    });

    await prisma.workflowRun.update({
      where: { id: createdRun.id },
      data: { status: 'RUNNING', startedAt: new Date() },
    });
    const updatedNode = await prisma.nodeRun.update({
      where: { id: agentNodeRun.id },
      data: {
        status: 'RUNNING',
        leaseOwner: workerId,
        fenceToken: 1n,
        leaseUntil: new Date(Date.now() + 60_000),
      },
    });

    return {
      workspaceId: ws.id,
      runId: createdRun.id,
      nodeRunId: updatedNode.id,
      nodeId: agentNodeDef.id,
      node: agentNodeDef,
      fenceToken: updatedNode.fenceToken,
      workerId,
    };
  }

  function createRunner() {
    return new DurableAgentRunner({
      prisma,
      policyConfig: {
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
  }

  beforeAll(() => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL!);
  });

  afterAll(async () => {
    if (workspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    await prisma.$disconnect();
  });

  it('executes Issue Triage template end-to-end with real MCP tools & durable checkpoints', async () => {
    const tpl = WORKFLOW_TEMPLATES.find((t) => t.id === 'ai-github-issue-triage')!;
    const seeded = await seedAgentRun(tpl.definition, {
      repository: 'acme-org/flowforge-demo',
      issueNumber: 101,
      title: 'Worker lease timeout investigation',
      body: '500 crash error when heartbeat expires.',
    });

    const runner = createRunner();
    const res = await runner.run({
      ...seeded,
      runInput: {
        repository: 'acme-org/flowforge-demo',
        issueNumber: 101,
        title: 'Worker lease timeout investigation',
        body: '500 crash error when heartbeat expires.',
      },
      predecessorOutputs: {},
      signal: new AbortController().signal,
    });

    expect(res.isMock).toBe(true);
    expect(res.provider).toBe('mock');
    expect(res.toolCallCount).toBe(2); // search_issues + get_issue over real MCP stdio
    expect(res.output.category).toBe('bug');
    expect(res.output.requiresHumanApproval).toBe(true);

    const steps = await prisma.agentStep.findMany({
      where: { nodeRunId: seeded.nodeRunId },
      orderBy: { stepIndex: 'asc' },
    });
    expect(steps.some((s) => s.kind === 'TOOL_CALL' && s.toolName === 'search_issues')).toBe(true);
    expect(steps.some((s) => s.kind === 'TOOL_CALL' && s.toolName === 'get_issue')).toBe(true);
    expect(steps.some((s) => s.kind === 'FINAL_OUTPUT' && s.status === 'COMPLETED')).toBe(true);
  });

  it('executes Engineering Status Report template with 3 MCP tools', async () => {
    const tpl = WORKFLOW_TEMPLATES.find((t) => t.id === 'ai-engineering-status-report')!;
    const seeded = await seedAgentRun(tpl.definition, {
      repository: 'acme-org/flowforge-demo',
      ref: 'main',
    });

    const runner = createRunner();
    const res = await runner.run({
      ...seeded,
      runInput: { repository: 'acme-org/flowforge-demo', ref: 'main' },
      predecessorOutputs: {},
      signal: new AbortController().signal,
    });

    expect(res.isMock).toBe(true);
    expect(res.toolCallCount).toBe(3);
    expect(res.output.overallStatus).toBe('healthy');
    expect(Number(res.output.openIssueCount)).toBeGreaterThanOrEqual(1);
    expect(Number(res.output.openPullRequestCount)).toBeGreaterThanOrEqual(1);
  });

  it('blocks unauthorized tools, live write attempts, and forbidden labels at runtime', async () => {
    const makeDef = (mockScenario: string): WorkflowDefinition => ({
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: {} },
        {
          id: 'agent',
          type: 'aiAgent',
          config: {
            provider: 'mock',
            model: 'flowforge-mock-triage-v1',
            instructions: 'Triage.',
            maxSteps: 3,
            maxToolCalls: 2,
            outputSchema: 'issue_triage',
            allowedTools: ['search_issues'],
            mockScenario,
          },
        },
        { id: 'end', type: 'output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'agent', port: 'default' },
        { from: 'agent', to: 'end', port: 'default' },
      ],
    });

    const runner = createRunner();

    const s1 = await seedAgentRun(makeDef('adversarial_write_attempt'), { title: 'x', body: 'y' });
    await expect(
      runner.run({
        ...s1,
        runInput: { title: 'x', body: 'y' },
        predecessorOutputs: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'LIVE_WRITE_APPROVAL_REQUIRED' });

    const s2 = await seedAgentRun(makeDef('adversarial_unauthorized_tool'), {
      title: 'x',
      body: 'y',
    });
    await expect(
      runner.run({
        ...s2,
        runInput: { title: 'x', body: 'y' },
        predecessorOutputs: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'LIVE_WRITE_APPROVAL_REQUIRED' });

    const s3 = await seedAgentRun(makeDef('adversarial_forbidden_label'), {
      title: 'x',
      body: 'y',
    });
    await expect(
      runner.run({
        ...s3,
        runInput: { title: 'x', body: 'y' },
        predecessorOutputs: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'AGENT_OUTPUT_POLICY_VIOLATION' });

    // Bounded schema repair succeeds once
    const s4 = await seedAgentRun(makeDef('malformed_json_then_recover'), {
      title: 'Crash error 500',
      body: 'Exception on API route',
    });
    const recovered = await runner.run({
      ...s4,
      runInput: { title: 'Crash error 500', body: 'Exception on API route' },
      predecessorOutputs: {},
      signal: new AbortController().signal,
    });
    expect(recovered.output.category).toBe('bug');
  });
});
