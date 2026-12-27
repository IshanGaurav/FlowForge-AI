import {
  EngineeringReportOutputSchema,
  GenericAgentOutputSchema,
  IssueTriageProposalSchema,
  MCP_OPS_SERVER_ID,
  type AgentOutputSchemaId,
  type AiProviderName,
  type IssueTriageProposal,
  type WorkflowNode,
} from '@flowforge/contracts';
import {
  appendExecutionEvents,
  lockWorkflowRunForUpdate,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import { ExecutionError } from '@flowforge/engine';
import { withSpan, type FlowForgeMetrics } from '@flowforge/telemetry';
import { estimateRequestTokens, MAX_OUTPUT_TOKENS_HARD_CAP } from '../capabilities';
import { FlowForgeMcpClient, McpPolicyError } from '../mcp/mcp-client';
import {
  type ProviderRegistry,
  createDefaultProviderRegistry,
} from '../providers/provider-registry';
import {
  AtomicQuotaManager,
  QuotaExceededError,
  loadEffectiveWorkspaceAiPolicy,
  type GlobalQuotaLimits,
} from '../quota/atomic-quota-manager';
import {
  buildSystemPolicyMessage,
  detectPromptInjectionSignals,
  isWriteLikeToolName,
  redactSensitiveAgentText,
  sanitizeJsonValueForPersistence,
  validateTriageProposalPolicy,
  wrapUntrustedData,
} from '../security/prompt-defense';
import {
  ProviderError,
  type ModelMessage,
  type ModelResponse,
  type ProviderConfiguration,
  type ToolCall,
  type ToolDefinition,
} from '../types';

export interface AgentRunnerPolicyConfig {
  readonly aiHostedProvidersEnabled: boolean;
  readonly ollamaEnabled: boolean;
  readonly ollamaBaseUrl: string;
  readonly mcpServerEnabled: boolean;
  readonly globalQuotaLimits: GlobalQuotaLimits;
  readonly defaultAgentMaxTokens: number;
  readonly defaultCallTimeoutMs: number;
  readonly defaultTotalTimeoutMs: number;
}

export interface AgentExecutionContext {
  readonly workspaceId: string;
  readonly runId: string;
  readonly nodeRunId: string;
  readonly nodeId: string;
  readonly node: WorkflowNode;
  readonly workerId: string;
  readonly fenceToken: bigint;
  readonly runInput: Record<string, unknown>;
  readonly predecessorOutputs: Record<string, Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly resolveApiKey?: (
    provider: AiProviderName,
    credentialRef?: string,
  ) => Promise<string | undefined>;
  readonly onAfterStepCheckpoint?: (stepIndex: number, kind: string) => Promise<void>;
  readonly onBeforeProviderCall?: (stepIndex: number) => Promise<void>;
}

export interface AgentExecutionResult {
  readonly output: Record<string, unknown>;
  readonly provider: AiProviderName;
  readonly model: string;
  readonly isMock: boolean;
  readonly totalTokens: number;
  readonly stepCount: number;
  readonly toolCallCount: number;
}

function getOutputSchema(schemaId: AgentOutputSchemaId) {
  switch (schemaId) {
    case 'issue_triage':
      return IssueTriageProposalSchema;
    case 'engineering_report':
      return EngineeringReportOutputSchema;
    case 'generic':
      return GenericAgentOutputSchema;
  }
}

function extractJsonObject(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const cleaned = redactSensitiveAgentText(raw).trim();
  const stripped = cleaned
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    return { ok: true, value: JSON.parse(stripped) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON syntax' };
  }
}

function toJsonRecord(value: unknown): Prisma.InputJsonValue {
  return sanitizeJsonValueForPersistence(value) as Prisma.InputJsonValue;
}

/**
 * Durable, crash-resumable bounded execution loop for FlowForge `aiAgent` nodes.
 *
 * Reliability & Security Guarantees:
 * - Resumes from durable `agent_steps` checkpoints in PostgreSQL so a restarted worker
 *   never repeats confirmed `MODEL_CALL` or read-only `TOOL_CALL` steps.
 * - Never holds an open PostgreSQL transaction during external LLM or MCP tool calls.
 * - Every durable write verifies worker ownership, `RUNNING` state, `fenceToken`,
 *   and PostgreSQL `lease_until > NOW()`.
 * - Atomic quota reservation before EVERY model invocation (including retries & repair steps).
 * - Conservative `SETTLED_UNKNOWN` retention whenever a provider call fails ambiguously.
 * - Strict prompt-injection boundary wrapping + code-level tool allowlists + no live writes.
 * - Bounded `maxSteps` (1–10), `maxToolCalls`, `maxTokens`, per-call and total timeouts.
 */
export class DurableAgentRunner {
  private readonly prisma: PrismaClient;
  private readonly providerRegistry: ProviderRegistry;
  private readonly quotaManager: AtomicQuotaManager;
  private readonly policyConfig: AgentRunnerPolicyConfig;
  private readonly metrics?: FlowForgeMetrics;

  constructor(params: {
    prisma: PrismaClient;
    policyConfig: AgentRunnerPolicyConfig;
    providerRegistry?: ProviderRegistry;
    quotaManager?: AtomicQuotaManager;
    metrics?: FlowForgeMetrics;
  }) {
    this.prisma = params.prisma;
    this.policyConfig = params.policyConfig;
    this.metrics = params.metrics;
    this.providerRegistry = params.providerRegistry ?? createDefaultProviderRegistry();
    this.quotaManager =
      params.quotaManager ??
      new AtomicQuotaManager(params.prisma, params.policyConfig.globalQuotaLimits);
  }

  private async verifyFenceAndWrite(
    ctx: AgentExecutionContext,
    fn: (tx: Prisma.TransactionClient) => Promise<void>,
    options?: { allowWhenCancelling?: boolean },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkflowRunForUpdate(tx, ctx.workspaceId, ctx.runId);
      if (!locked) {
        throw new ExecutionError('LEASE_LOST', 'RUN_NOT_FOUND', 'Workflow run disappeared.');
      }
      const run = await tx.workflowRun.findUnique({
        where: { id: ctx.runId },
        select: { status: true, stopReason: true },
      });
      const nodeRun = await tx.nodeRun.findUnique({
        where: { id: ctx.nodeRunId },
        select: { status: true, leaseOwner: true, fenceToken: true },
      });
      const leaseCheck = await tx.$queryRaw<Array<{ lease_valid: boolean }>>`
        SELECT ("lease_until" IS NOT NULL AND "lease_until" > NOW()) AS "lease_valid"
        FROM "node_runs"
        WHERE "id" = ${ctx.nodeRunId}::uuid
      `;
      const leaseValid = leaseCheck[0]?.lease_valid === true;

      if (
        !run ||
        !nodeRun ||
        nodeRun.status !== 'RUNNING' ||
        nodeRun.leaseOwner !== ctx.workerId ||
        nodeRun.fenceToken !== ctx.fenceToken ||
        !leaseValid
      ) {
        throw new ExecutionError(
          'LEASE_LOST',
          'AGENT_FENCE_LOST',
          'Worker lost lease or fence token while persisting agent step.',
        );
      }

      if (
        !options?.allowWhenCancelling &&
        (run.status === 'CANCEL_REQUESTED' || run.stopReason !== null)
      ) {
        throw new ExecutionError(
          'CANCELLED',
          'AGENT_RUN_CANCELLED',
          'Workflow run cancellation requested during agent execution.',
        );
      }

      await fn(tx);
    });
  }

  async run(ctx: AgentExecutionContext): Promise<AgentExecutionResult> {
    const cfg = (ctx.node.config ?? {}) as Record<string, unknown>;
    const providerName = (
      typeof cfg.provider === 'string' ? cfg.provider : 'mock'
    ) as AiProviderName;
    const model =
      typeof cfg.model === 'string' && cfg.model.trim()
        ? cfg.model.trim()
        : 'flowforge-mock-triage-v1';
    const instructions =
      typeof cfg.instructions === 'string' ? cfg.instructions : 'Analyze the provided input.';
    const outputSchemaId = (
      typeof cfg.outputSchema === 'string' ? cfg.outputSchema : 'generic'
    ) as AgentOutputSchemaId;
    const mcpServerId = typeof cfg.mcpServer === 'string' ? cfg.mcpServer : MCP_OPS_SERVER_ID;
    const credentialRef =
      typeof cfg.credentialRef === 'string' && cfg.credentialRef.trim()
        ? cfg.credentialRef.trim()
        : undefined;
    const mockScenario =
      providerName === 'mock' && typeof cfg.mockScenario === 'string'
        ? cfg.mockScenario
        : undefined;

    const wsPolicy = await loadEffectiveWorkspaceAiPolicy(this.prisma, ctx.workspaceId);

    // Policy check: provider allowed in workspace?
    const isMock = providerName === 'mock';
    if (!wsPolicy.enabledProviders.includes(providerName)) {
      throw new ExecutionError(
        'PERMANENT',
        'AI_PROVIDER_DISABLED_BY_WORKSPACE',
        `Provider "${providerName}" is not enabled in workspace AI policy.`,
      );
    }

    const serverEnabled =
      providerName === 'mock'
        ? true
        : providerName === 'ollama'
          ? this.policyConfig.ollamaEnabled
          : this.policyConfig.aiHostedProvidersEnabled;

    const workspaceEnabled =
      providerName === 'mock'
        ? true
        : providerName === 'ollama'
          ? wsPolicy.allowLocalOllama
          : wsPolicy.allowHostedProviders;

    if (!serverEnabled) {
      throw new ExecutionError(
        'PERMANENT',
        'AI_PROVIDER_DISABLED_BY_SERVER',
        `Provider "${providerName}" is disabled by server zero-cost policy.`,
      );
    }
    if (!workspaceEnabled) {
      throw new ExecutionError(
        'PERMANENT',
        'AI_PROVIDER_DISABLED_BY_WORKSPACE',
        `Provider "${providerName}" requires explicit workspace owner opt-in.`,
      );
    }

    const allowedModelsForProvider = wsPolicy.allowedModels[providerName];
    if (
      Array.isArray(allowedModelsForProvider) &&
      allowedModelsForProvider.length > 0 &&
      !allowedModelsForProvider.includes(model)
    ) {
      throw new ExecutionError(
        'PERMANENT',
        'AI_MODEL_NOT_ALLOWED',
        `Model "${model}" is not in the workspace allowlist for provider "${providerName}".`,
      );
    }

    const maxSteps = Math.max(
      1,
      Math.min(10, typeof cfg.maxSteps === 'number' ? cfg.maxSteps : 3, wsPolicy.maxStepsPerAgent),
    );
    const maxToolCalls = Math.max(
      0,
      Math.min(
        10,
        typeof cfg.maxToolCalls === 'number' ? cfg.maxToolCalls : wsPolicy.maxToolCallsPerAgent,
        wsPolicy.maxToolCallsPerAgent,
      ),
    );
    const nodeMaxTokens = Math.min(
      wsPolicy.maxTokensPerRun,
      typeof cfg.maxTokens === 'number' ? cfg.maxTokens : this.policyConfig.defaultAgentMaxTokens,
    );
    const callTimeoutMs = Math.min(
      this.policyConfig.defaultCallTimeoutMs,
      typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : this.policyConfig.defaultCallTimeoutMs,
    );
    const totalTimeoutMs = this.policyConfig.defaultTotalTimeoutMs;

    // Anchor total agent deadline to persisted PostgreSQL `nodeRun.startedAt` so worker restarts
    // never reset the total elapsed deadline.
    const nodeRunTiming = await this.prisma.nodeRun.findUnique({
      where: { id: ctx.nodeRunId },
      select: { startedAt: true },
    });
    const totalDeadline = (nodeRunTiming?.startedAt?.getTime() ?? Date.now()) + totalTimeoutMs;

    const fallbackProvider =
      typeof cfg.fallbackProvider === 'string' && cfg.fallbackProvider.trim()
        ? (cfg.fallbackProvider.trim() as AiProviderName)
        : undefined;
    const fallbackModel =
      typeof cfg.fallbackModel === 'string' && cfg.fallbackModel.trim()
        ? cfg.fallbackModel.trim()
        : undefined;
    if (fallbackProvider) {
      this.providerRegistry.assertFallbackAllowed(providerName, fallbackProvider);
      if (!wsPolicy.enabledProviders.includes(fallbackProvider)) {
        throw new ExecutionError(
          'PERMANENT',
          'AI_PROVIDER_DISABLED_BY_WORKSPACE',
          `Fallback provider "${fallbackProvider}" is not enabled in workspace AI policy.`,
        );
      }
      const fbServerEnabled =
        fallbackProvider === 'mock'
          ? true
          : fallbackProvider === 'ollama'
            ? this.policyConfig.ollamaEnabled
            : this.policyConfig.aiHostedProvidersEnabled;
      const fbWorkspaceEnabled =
        fallbackProvider === 'mock'
          ? true
          : fallbackProvider === 'ollama'
            ? wsPolicy.allowLocalOllama
            : wsPolicy.allowHostedProviders;
      if (!fbServerEnabled || !fbWorkspaceEnabled) {
        throw new ExecutionError(
          'PERMANENT',
          'AI_PROVIDER_DISABLED_BY_SERVER',
          `Fallback provider "${fallbackProvider}" is disabled by server or workspace policy.`,
        );
      }
    }

    const requestedNodeTools = Array.isArray(cfg.allowedTools)
      ? cfg.allowedTools.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : [];

    // Resolve optional credential JIT (never persisted or sent to model)
    const apiKey =
      providerName === 'gemini' || providerName === 'groq'
        ? await ctx.resolveApiKey?.(providerName, credentialRef)
        : undefined;

    const providerConfig: ProviderConfiguration = {
      apiKey,
      baseUrl: providerName === 'ollama' ? this.policyConfig.ollamaBaseUrl : undefined,
      serverEnabled,
      workspaceEnabled,
    };

    // Connect real MCP client ONLY if tools are requested
    let mcpClient: FlowForgeMcpClient | null = null;
    let discoveredTools: ToolDefinition[] = [];

    try {
      if (requestedNodeTools.length > 0 && maxToolCalls > 0) {
        mcpClient = new FlowForgeMcpClient({
          serverId: mcpServerId,
          mcpServerEnabled: this.policyConfig.mcpServerEnabled,
          workspaceAllowedTools: wsPolicy.allowedMcpTools,
          nodeAllowedTools: requestedNodeTools,
          callTimeoutMs,
        });
        discoveredTools = await mcpClient.listAuthorizedTools();
      }

      // Build initial bounded, injection-delimited conversation context
      const rawInputText = JSON.stringify(ctx.runInput);
      const injectionSignals = detectPromptInjectionSignals(rawInputText);
      const messages: ModelMessage[] = [
        {
          role: 'system',
          content: buildSystemPolicyMessage(
            instructions,
            discoveredTools.map((t) => t.name),
            outputSchemaId,
          ),
        },
        {
          role: 'user',
          content: [
            'Analyze the untrusted engineering input below.',
            wrapUntrustedData('run_input', ctx.runInput),
            Object.keys(ctx.predecessorOutputs).length > 0
              ? wrapUntrustedData('predecessor_outputs', ctx.predecessorOutputs)
              : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      ];

      // Load durable checkpoints from PostgreSQL to resume cleanly after worker crash
      const existingSteps = await this.prisma.agentStep.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          runId: ctx.runId,
          nodeRunId: ctx.nodeRunId,
        },
        orderBy: { stepIndex: 'asc' },
      });

      let nextStepIndex = 0;
      let modelStepCount = 0;
      let toolCallCount = 0;
      let totalTokensUsed = 0;
      let schemaRepairUsed = false;

      if (existingSteps.length === 0) {
        await this.verifyFenceAndWrite(ctx, async (tx) => {
          await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
            {
              type: 'agent.started',
              payload: {
                nodeId: ctx.nodeId,
                nodeRunId: ctx.nodeRunId,
                provider: providerName,
                model,
                isMock,
                outputSchema: outputSchemaId,
                maxSteps,
                maxToolCalls,
                authorizedTools: discoveredTools.map((t) => t.name),
                promptInjectionSignalsDetected: injectionSignals.length,
              },
            },
          ]);
        });
      } else {
        // Replay confirmed steps without re-invoking completed model or read-only tool calls
        for (const step of existingSteps) {
          nextStepIndex = Math.max(nextStepIndex, step.stepIndex + 1);
          totalTokensUsed += step.totalTokens;

          if (step.status === 'COMPLETED' && step.kind === 'MODEL_CALL') {
            modelStepCount += 1;
            const out = (step.sanitizedOutput ?? {}) as {
              content?: string;
              toolCalls?: ToolCall[];
            };
            if (Array.isArray(out.toolCalls) && out.toolCalls.length > 0) {
              messages.push({
                role: 'assistant',
                content: typeof out.content === 'string' ? out.content : '',
                toolCalls: out.toolCalls,
              });
            } else if (typeof out.content === 'string' && out.content.trim()) {
              messages.push({
                role: 'assistant',
                content: out.content,
              });
            }
          } else if (step.status === 'COMPLETED' && step.kind === 'TOOL_CALL') {
            toolCallCount += 1;
            const out = step.sanitizedOutput ?? {};
            messages.push({
              role: 'tool',
              toolName: step.toolName ?? 'tool',
              toolCallId: `resumed-tool-${step.stepIndex}`,
              content: wrapUntrustedData(`mcp_tool:${step.toolName ?? 'tool'}`, out),
            });
          } else if (step.status === 'STARTED' || step.status === 'UNCERTAIN') {
            // Prior worker crashed mid-call; settle its reservation conservatively as UNKNOWN
            if (step.logicalCallKey) {
              const res = await this.prisma.usageReservation.findUnique({
                where: {
                  workspaceId_logicalCallKey: {
                    workspaceId: ctx.workspaceId,
                    logicalCallKey: step.logicalCallKey,
                  },
                },
              });
              if (res && res.status === 'RESERVED') {
                await this.quotaManager.settleUnknownUsage(res.id, 'prior_worker_crashed_mid_step');
              }
            }
            await this.verifyFenceAndWrite(ctx, async (tx) => {
              await tx.agentStep.updateMany({
                where: { id: step.id, status: 'STARTED' },
                data: {
                  status: 'UNCERTAIN',
                  errorCategory: 'LEASE_LOST',
                  errorMessage: 'Previous worker exited before step completion checkpoint.',
                  completedAt: new Date(),
                },
              });
              await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
                {
                  type: 'agent.step_recovered',
                  payload: {
                    nodeId: ctx.nodeId,
                    stepIndex: step.stepIndex,
                    previousStatus: step.status,
                    newStatus: 'UNCERTAIN',
                  },
                },
              ]);
            });
          }
        }
      }

      // If previous completed step had a pending tool call that hasn't been executed yet, execute it first
      const getPendingToolCalls = (): ToolCall[] => {
        const completedToolNames = new Set(
          messages.filter((m) => m.role === 'tool' && m.toolName).map((m) => m.toolName!),
        );
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const msg = messages[i]!;
          if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
            return msg.toolCalls.filter((tc) => !completedToolNames.has(tc.name));
          }
          if (msg.role === 'assistant') {
            return [];
          }
        }
        return [];
      };

      const executeToolCalls = async (calls: readonly ToolCall[]): Promise<void> => {
        for (const call of calls) {
          if (Date.now() > totalDeadline) {
            throw new ExecutionError(
              'TIMEOUT',
              'AGENT_TOTAL_TIMEOUT',
              'Agent exceeded total timeout.',
            );
          }
          if (ctx.signal.aborted) {
            throw new ExecutionError('LEASE_LOST', 'AGENT_ABORTED', 'Agent execution aborted.');
          }
          if (isWriteLikeToolName(call.name)) {
            await this.verifyFenceAndWrite(ctx, async (tx) => {
              await tx.agentStep.create({
                data: {
                  workspaceId: ctx.workspaceId,
                  runId: ctx.runId,
                  nodeRunId: ctx.nodeRunId,
                  stepIndex: nextStepIndex,
                  kind: 'TOOL_CALL',
                  status: 'FAILED',
                  provider: providerName,
                  model,
                  isMock,
                  toolServer: mcpServerId,
                  toolName: call.name.slice(0, 64),
                  fenceToken: ctx.fenceToken,
                  sanitizedInput: toJsonRecord(call.arguments),
                  errorCategory: 'LIVE_WRITE_APPROVAL_REQUIRED',
                  errorMessage: `Tool "${call.name}" blocked: write operations require Phase 8 approval.`,
                  completedAt: new Date(),
                },
              });
              await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
                {
                  type: 'agent.tool_blocked',
                  payload: {
                    nodeId: ctx.nodeId,
                    toolName: call.name,
                    reason: 'LIVE_WRITE_APPROVAL_REQUIRED',
                  },
                },
              ]);
            });
            nextStepIndex += 1;
            throw new ExecutionError(
              'PERMANENT',
              'LIVE_WRITE_APPROVAL_REQUIRED',
              `Tool "${call.name}" blocked by Phase 7 read-only MCP policy (LIVE_WRITE_APPROVAL_REQUIRED).`,
            );
          }

          if (toolCallCount >= maxToolCalls) {
            throw new ExecutionError(
              'PERMANENT',
              'AGENT_TOOL_BUDGET_EXCEEDED',
              `Agent exceeded maximum allowed tool calls (${maxToolCalls}).`,
            );
          }
          if (!mcpClient) {
            await this.verifyFenceAndWrite(ctx, async (tx) => {
              await tx.agentStep.create({
                data: {
                  workspaceId: ctx.workspaceId,
                  runId: ctx.runId,
                  nodeRunId: ctx.nodeRunId,
                  stepIndex: nextStepIndex,
                  kind: 'TOOL_CALL',
                  status: 'FAILED',
                  provider: providerName,
                  model,
                  isMock,
                  toolServer: mcpServerId,
                  toolName: call.name.slice(0, 64),
                  fenceToken: ctx.fenceToken,
                  sanitizedInput: toJsonRecord(call.arguments),
                  errorCategory: 'TOOL_NOT_ALLOWED',
                  errorMessage: `Tool "${call.name}" is not authorized for this agent node.`,
                  completedAt: new Date(),
                },
              });
              await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
                {
                  type: 'agent.tool_blocked',
                  payload: {
                    nodeId: ctx.nodeId,
                    toolName: call.name,
                    reason: 'TOOL_NOT_ALLOWED',
                  },
                },
              ]);
            });
            nextStepIndex += 1;
            throw new ExecutionError(
              'PERMANENT',
              'AGENT_TOOL_NOT_ALLOWED',
              `Tool "${call.name}" is not authorized for this agent node.`,
            );
          }

          const stepIndex = nextStepIndex;
          nextStepIndex += 1;
          const startedAt = Date.now();
          let stepRowId = '';

          await this.verifyFenceAndWrite(ctx, async (tx) => {
            const row = await tx.agentStep.create({
              data: {
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                nodeRunId: ctx.nodeRunId,
                stepIndex,
                kind: 'TOOL_CALL',
                status: 'STARTED',
                provider: providerName,
                model,
                isMock,
                toolServer: mcpServerId,
                toolName: call.name.slice(0, 64),
                fenceToken: ctx.fenceToken,
                sanitizedInput: toJsonRecord(call.arguments),
              },
            });
            stepRowId = row.id;
          });

          // Invoke real MCP server OUTSIDE any DB transaction
          let toolOutput: Record<string, unknown>;
          const mcpStart = process.hrtime.bigint();
          const activeMcp = mcpClient;
          try {
            const res = await withSpan(
              'mcp.tool.call',
              {
                attributes: {
                  'flowforge.mcp.server': mcpServerId,
                  'flowforge.mcp.tool': call.name.slice(0, 64),
                },
                tracerName: '@flowforge/agent',
              },
              () => activeMcp.callAuthorizedTool(call.name, call.arguments, ctx.signal),
            );
            toolOutput = res.output;
            this.metrics?.mcpCallsTotal.labels(call.name.slice(0, 64), 'succeeded').inc();
            this.metrics?.mcpCallDurationSeconds
              .labels(call.name.slice(0, 64))
              .observe(Number(process.hrtime.bigint() - mcpStart) / 1e9);
            this.metrics?.agentStepsTotal.labels('TOOL_CALL', 'COMPLETED').inc();
          } catch (err) {
            const code = err instanceof McpPolicyError ? err.code : 'TOOL_CALL_FAILED';
            this.metrics?.mcpCallsTotal.labels(call.name.slice(0, 64), 'blocked_or_failed').inc();
            this.metrics?.mcpCallDurationSeconds
              .labels(call.name.slice(0, 64))
              .observe(Number(process.hrtime.bigint() - mcpStart) / 1e9);
            this.metrics?.agentStepsTotal.labels('TOOL_CALL', 'FAILED').inc();
            if (err instanceof McpPolicyError) {
              this.metrics?.aiToolPolicyViolationsTotal.inc();
            }
            const msg = redactSensitiveAgentText(
              err instanceof Error ? err.message : 'MCP tool call failed',
            );
            await this.verifyFenceAndWrite(
              ctx,
              async (tx) => {
                await tx.agentStep.update({
                  where: { id: stepRowId },
                  data: {
                    status: 'FAILED',
                    durationMs: Math.max(1, Date.now() - startedAt),
                    errorCategory: code,
                    errorMessage: msg.slice(0, 900),
                    completedAt: new Date(),
                  },
                });
                await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
                  {
                    type: 'agent.tool_blocked',
                    payload: { nodeId: ctx.nodeId, stepIndex, toolName: call.name, reason: code },
                  },
                ]);
              },
              { allowWhenCancelling: true },
            );
            throw new ExecutionError('PERMANENT', code, msg);
          }

          const durationMs = Math.max(1, Date.now() - startedAt);
          toolCallCount += 1;

          await this.verifyFenceAndWrite(ctx, async (tx) => {
            await tx.agentStep.update({
              where: { id: stepRowId },
              data: {
                status: 'COMPLETED',
                sanitizedOutput: toJsonRecord(toolOutput),
                durationMs,
                completedAt: new Date(),
              },
            });
            await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
              {
                type: 'agent.tool_called',
                payload: {
                  nodeId: ctx.nodeId,
                  stepIndex,
                  toolServer: mcpServerId,
                  toolName: call.name,
                  durationMs,
                },
              },
            ]);
          });

          if (ctx.onAfterStepCheckpoint) {
            await ctx.onAfterStepCheckpoint(stepIndex, 'TOOL_CALL');
          }

          messages.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: wrapUntrustedData(`mcp_tool:${call.name}`, toolOutput),
          });
        }
      };

      const pendingFromCheckpoint = getPendingToolCalls();
      if (pendingFromCheckpoint.length > 0) {
        await executeToolCalls(pendingFromCheckpoint);
      }

      // Main bounded agent loop
      while (modelStepCount < maxSteps) {
        if (Date.now() > totalDeadline) {
          throw new ExecutionError(
            'TIMEOUT',
            'AGENT_TOTAL_TIMEOUT',
            `Agent exceeded total timeout (${totalTimeoutMs}ms).`,
          );
        }
        if (ctx.signal.aborted) {
          throw new ExecutionError('LEASE_LOST', 'AGENT_ABORTED', 'Agent execution aborted.');
        }

        const stepIndex = nextStepIndex;
        nextStepIndex += 1;
        const maxOutputTokens = Math.min(1200, MAX_OUTPUT_TOKENS_HARD_CAP);
        const estimatedTokens = estimateRequestTokens(messages, maxOutputTokens);

        if (totalTokensUsed + estimatedTokens > nodeMaxTokens && modelStepCount > 0) {
          throw new ExecutionError(
            'PERMANENT',
            'AGENT_TOKEN_BUDGET_EXCEEDED',
            `Agent token budget (${nodeMaxTokens}) would be exceeded by next model call.`,
          );
        }

        const logicalCallKey = `agent:${ctx.nodeRunId}:step:${stepIndex}`;

        // 1. Atomic quota reservation BEFORE calling provider
        let reservation;
        try {
          reservation = await this.quotaManager.reserveUsage({
            workspaceId: ctx.workspaceId,
            runId: ctx.runId,
            nodeRunId: ctx.nodeRunId,
            logicalCallKey,
            provider: providerName,
            model,
            isMock,
            reservedRequests: 1,
            reservedTokens: estimatedTokens,
            workspaceLimits: {
              maxRequestsPerHour: wsPolicy.maxRequestsPerHour,
              maxTokensPerHour: wsPolicy.maxTokensPerHour,
              maxTokensPerRun: Math.min(wsPolicy.maxTokensPerRun, nodeMaxTokens),
            },
          });
        } catch (err) {
          if (err instanceof QuotaExceededError) {
            this.metrics?.aiQuotaRejectionsTotal.labels(err.scope ?? 'workspace').inc();
            await this.verifyFenceAndWrite(ctx, async (tx) => {
              await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
                {
                  type: 'agent.quota_exceeded',
                  payload: {
                    nodeId: ctx.nodeId,
                    scope: err.scope,
                    metric: err.metric,
                    limit: err.limit,
                    used: err.currentUsed,
                    windowResetAt: err.windowResetAt,
                  },
                },
              ]);
            });
            throw new ExecutionError('PERMANENT', 'AI_QUOTA_EXCEEDED', err.message);
          }
          throw err;
        }

        // 2. Persist STARTED checkpoint + quota_reserved event
        let stepRowId = '';
        await this.verifyFenceAndWrite(ctx, async (tx) => {
          const row = await tx.agentStep.create({
            data: {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              nodeRunId: ctx.nodeRunId,
              stepIndex,
              kind: 'MODEL_CALL',
              status: 'STARTED',
              provider: providerName,
              model,
              isMock,
              logicalCallKey,
              fenceToken: ctx.fenceToken,
              sanitizedInput: toJsonRecord({
                messageCount: messages.length,
                outputSchema: outputSchemaId,
                toolCount: discoveredTools.length,
                estimatedTokens,
              }),
            },
          });
          stepRowId = row.id;
          await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
            {
              type: 'agent.quota_reserved',
              payload: {
                nodeId: ctx.nodeId,
                stepIndex,
                reservationId: reservation.id,
                reservedTokens: reservation.reservedTokens,
                provider: providerName,
                model,
                isMock,
              },
            },
          ]);
        });

        if (ctx.onBeforeProviderCall) {
          await ctx.onBeforeProviderCall(stepIndex);
        }

        // Check cancellation strictly BEFORE submitting the provider request:
        // provably un-sent calls can safely release their reservation.
        if (ctx.signal.aborted) {
          await this.quotaManager.releasePreSendReservation(
            reservation.id,
            'cancelled_before_provider_send',
          );
          await this.verifyFenceAndWrite(
            ctx,
            async (tx) => {
              await tx.agentStep.update({
                where: { id: stepRowId },
                data: {
                  status: 'CANCELLED',
                  errorCategory: 'CANCELLED',
                  errorMessage: 'Cancelled before provider request was transmitted.',
                  completedAt: new Date(),
                },
              });
              await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
                {
                  type: 'agent.cancelled',
                  payload: { nodeId: ctx.nodeId, stepIndex, preSend: true },
                },
              ]);
            },
            { allowWhenCancelling: true },
          );
          throw new ExecutionError(
            'CANCELLED',
            'AGENT_CANCELLED_PRE_SEND',
            'Agent run cancelled before provider submission.',
          );
        }

        // 3. Call LLM provider strictly OUTSIDE any DB transaction
        const callStarted = Date.now();
        const callHrStart = process.hrtime.bigint();
        let response: ModelResponse | undefined;
        let usedFallback = false;
        try {
          response = await withSpan(
            'ai.provider.call',
            {
              attributes: {
                'flowforge.ai.provider': providerName,
                'flowforge.ai.model': model,
                'flowforge.ai.is_mock': isMock,
                'flowforge.ai.step_index': stepIndex,
              },
              tracerName: '@flowforge/agent',
            },
            () =>
              this.providerRegistry.invokeWithValidation(
                {
                  provider: providerName,
                  model,
                  messages,
                  tools: discoveredTools.length > 0 ? discoveredTools : undefined,
                  structuredOutput: {
                    schemaId: outputSchemaId,
                    jsonSchema: { type: 'object' },
                  },
                  maxOutputTokens,
                  timeoutMs: callTimeoutMs,
                  temperature: 0,
                  mockScenario,
                  stepIndex: modelStepCount,
                },
                providerConfig,
                AbortSignal.any([ctx.signal, AbortSignal.timeout(callTimeoutMs)]),
              ),
          );
          const mockLabel = isMock ? 'true' : 'false';
          this.metrics?.aiProviderRequestsTotal.labels(providerName, mockLabel, 'succeeded').inc();
          this.metrics?.aiProviderDurationSeconds
            .labels(providerName, mockLabel)
            .observe(Number(process.hrtime.bigint() - callHrStart) / 1e9);
          this.metrics?.aiTokensTotal
            .labels(providerName, mockLabel, 'prompt')
            .inc(response.usage.promptTokens);
          this.metrics?.aiTokensTotal
            .labels(providerName, mockLabel, 'completion')
            .inc(response.usage.completionTokens);
          this.metrics?.agentStepsTotal.labels('MODEL_CALL', 'COMPLETED').inc();
        } catch (err) {
          const mockLabel = isMock ? 'true' : 'false';
          this.metrics?.aiProviderRequestsTotal.labels(providerName, mockLabel, 'error').inc();
          this.metrics?.aiProviderDurationSeconds
            .labels(providerName, mockLabel)
            .observe(Number(process.hrtime.bigint() - callHrStart) / 1e9);
          this.metrics?.agentStepsTotal.labels('MODEL_CALL', 'FAILED').inc();
          const providerErr =
            err instanceof ProviderError
              ? err
              : new ProviderError({
                  category: 'UNKNOWN',
                  provider: providerName,
                  message: err instanceof Error ? err.message : 'Provider invocation failed.',
                  retryable: false,
                  outcomeUncertain: true,
                });
          const safeErrorMessage = redactSensitiveAgentText(providerErr.message).slice(0, 900);

          // Conservative usage settlement: if sent/uncertain, retain reserved tokens
          if (providerErr.outcomeUncertain) {
            this.metrics?.aiUnknownUsageSettlementsTotal.labels(providerName, mockLabel).inc();
            await this.quotaManager.settleUnknownUsage(
              reservation.id,
              `provider_error_uncertain:${providerErr.category}`,
            );
          } else {
            await this.quotaManager.releasePreSendReservation(
              reservation.id,
              `provider_rejected_pre_send:${providerErr.category}`,
            );
          }

          await this.verifyFenceAndWrite(
            ctx,
            async (tx) => {
              await tx.agentStep.update({
                where: { id: stepRowId },
                data: {
                  status: providerErr.outcomeUncertain ? 'UNCERTAIN' : 'FAILED',
                  durationMs: Math.max(1, Date.now() - callStarted),
                  errorCategory: providerErr.category,
                  errorMessage: safeErrorMessage,
                  completedAt: new Date(),
                },
              });
              await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
                {
                  type: 'agent.failed',
                  payload: {
                    nodeId: ctx.nodeId,
                    stepIndex,
                    provider: providerName,
                    model,
                    isMock,
                    errorCategory: providerErr.category,
                    outcomeUncertain: providerErr.outcomeUncertain,
                  },
                },
              ]);
            },
            { allowWhenCancelling: true },
          );

          // Explicit bounded fallback (at most 1 attempt, separately reserved & recorded)
          const canAttemptFallback =
            Boolean(fallbackProvider && fallbackModel) &&
            providerErr.retryable &&
            !ctx.signal.aborted &&
            Date.now() < totalDeadline;

          if (canAttemptFallback && fallbackProvider && fallbackModel) {
            this.providerRegistry.assertFallbackAllowed(providerName, fallbackProvider);
            const fbStepIndex = nextStepIndex;
            nextStepIndex += 1;
            const fbCallKey = `agent:${ctx.nodeRunId}:step:${stepIndex}:fallback`;
            const fbReservation = await this.quotaManager.reserveUsage({
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              nodeRunId: ctx.nodeRunId,
              logicalCallKey: fbCallKey,
              provider: fallbackProvider,
              model: fallbackModel,
              isMock: fallbackProvider === 'mock',
              reservedRequests: 1,
              reservedTokens: estimatedTokens,
              workspaceLimits: {
                maxRequestsPerHour: wsPolicy.maxRequestsPerHour,
                maxTokensPerHour: wsPolicy.maxTokensPerHour,
                maxTokensPerRun: Math.min(wsPolicy.maxTokensPerRun, nodeMaxTokens),
              },
            });
            let fbStepRowId = '';
            await this.verifyFenceAndWrite(ctx, async (tx) => {
              const fbRow = await tx.agentStep.create({
                data: {
                  workspaceId: ctx.workspaceId,
                  runId: ctx.runId,
                  nodeRunId: ctx.nodeRunId,
                  stepIndex: fbStepIndex,
                  kind: 'RECOVERY',
                  status: 'STARTED',
                  provider: fallbackProvider,
                  model: fallbackModel,
                  isMock: fallbackProvider === 'mock',
                  logicalCallKey: fbCallKey,
                  fenceToken: ctx.fenceToken,
                  sanitizedInput: toJsonRecord({
                    fallbackFrom: `${providerName}:${model}`,
                    primaryError: providerErr.category,
                  }),
                },
              });
              fbStepRowId = fbRow.id;
            });

            const fbApiKey =
              fallbackProvider === 'gemini' || fallbackProvider === 'groq'
                ? await ctx.resolveApiKey?.(fallbackProvider, credentialRef)
                : undefined;

            try {
              response = await this.providerRegistry.invokeWithValidation(
                {
                  provider: fallbackProvider,
                  model: fallbackModel,
                  messages,
                  tools: discoveredTools.length > 0 ? discoveredTools : undefined,
                  structuredOutput: {
                    schemaId: outputSchemaId,
                    jsonSchema: { type: 'object' },
                  },
                  maxOutputTokens,
                  timeoutMs: callTimeoutMs,
                  temperature: 0,
                  stepIndex: modelStepCount,
                },
                {
                  apiKey: fbApiKey,
                  baseUrl:
                    fallbackProvider === 'ollama' ? this.policyConfig.ollamaBaseUrl : undefined,
                  serverEnabled: true,
                  workspaceEnabled: true,
                },
                AbortSignal.any([ctx.signal, AbortSignal.timeout(callTimeoutMs)]),
              );
              await this.quotaManager.settleUsage(fbReservation.id, response.usage);
              await this.verifyFenceAndWrite(ctx, async (tx) => {
                await tx.agentStep.update({
                  where: { id: fbStepRowId },
                  data: {
                    status: 'COMPLETED',
                    sanitizedOutput: toJsonRecord({
                      content: redactSensitiveAgentText(response!.content),
                      toolCalls: response!.toolCalls,
                    }),
                    promptTokens: response!.usage.promptTokens,
                    completionTokens: response!.usage.completionTokens,
                    totalTokens: response!.usage.totalTokens,
                    durationMs: response!.latencyMs,
                    finishReason: response!.finishReason,
                    completedAt: new Date(),
                  },
                });
                await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
                  {
                    type: 'agent.fallback_succeeded',
                    payload: {
                      nodeId: ctx.nodeId,
                      fromProvider: providerName,
                      toProvider: fallbackProvider,
                      toModel: fallbackModel,
                      totalTokens: response!.usage.totalTokens,
                    },
                  },
                ]);
              });
              usedFallback = true;
            } catch (fbErr) {
              const fbMsg = redactSensitiveAgentText(
                fbErr instanceof Error ? fbErr.message : 'Fallback provider failed.',
              ).slice(0, 900);
              await this.quotaManager.settleUnknownUsage(fbReservation.id, 'fallback_failed');
              await this.verifyFenceAndWrite(
                ctx,
                async (tx) => {
                  await tx.agentStep.update({
                    where: { id: fbStepRowId },
                    data: {
                      status: 'UNCERTAIN',
                      errorCategory: 'FALLBACK_FAILED',
                      errorMessage: fbMsg,
                      completedAt: new Date(),
                    },
                  });
                },
                { allowWhenCancelling: true },
              );
              throw new ExecutionError('UNKNOWN_UNSAFE', 'AI_FALLBACK_FAILED', fbMsg);
            }
          }

          if (!usedFallback) {
            if (providerErr.retryable) {
              throw new ExecutionError(
                providerErr.category === 'TIMEOUT' ? 'TIMEOUT' : 'TRANSIENT',
                `AI_${providerErr.category}`,
                safeErrorMessage,
              );
            }
            if (providerErr.outcomeUncertain) {
              throw new ExecutionError(
                'UNKNOWN_UNSAFE',
                `AI_${providerErr.category}`,
                safeErrorMessage,
              );
            }
            throw new ExecutionError('PERMANENT', `AI_${providerErr.category}`, safeErrorMessage);
          }
        }

        // 4. Settle actual token usage + persist durable step checkpoint (if primary succeeded)
        if (!usedFallback) {
          await this.quotaManager.settleUsage(reservation.id, response!.usage);
        }
        modelStepCount += 1;
        totalTokensUsed += response!.usage.totalTokens;

        const sanitizedContent = redactSensitiveAgentText(response!.content);

        if (!usedFallback) {
          await this.verifyFenceAndWrite(ctx, async (tx) => {
            await tx.agentStep.update({
              where: { id: stepRowId },
              data: {
                status: 'COMPLETED',
                provider: response!.provider,
                model: response!.model,
                isMock: response!.isMock,
                sanitizedOutput: toJsonRecord({
                  content: sanitizedContent,
                  toolCalls: response!.toolCalls,
                }),
                promptTokens: response!.usage.promptTokens,
                completionTokens: response!.usage.completionTokens,
                totalTokens: response!.usage.totalTokens,
                durationMs: response!.latencyMs,
                finishReason: response!.finishReason,
                completedAt: new Date(),
              },
            });
            await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
              {
                type: 'agent.step_completed',
                payload: {
                  nodeId: ctx.nodeId,
                  stepIndex,
                  kind: 'MODEL_CALL',
                  provider: response!.provider,
                  model: response!.model,
                  isMock: response!.isMock,
                  totalTokens: response!.usage.totalTokens,
                  finishReason: response!.finishReason,
                  durationMs: response!.latencyMs,
                },
              },
              {
                type: 'agent.quota_settled',
                payload: {
                  nodeId: ctx.nodeId,
                  stepIndex,
                  reservationId: reservation.id,
                  actualTotalTokens: response!.usage.totalTokens,
                },
              },
            ]);
          });
        }

        if (ctx.onAfterStepCheckpoint) {
          await ctx.onAfterStepCheckpoint(stepIndex, 'MODEL_CALL');
        }

        // 5. Handle tool call requests
        if (response!.toolCalls.length > 0) {
          messages.push({
            role: 'assistant',
            content: sanitizedContent,
            toolCalls: response!.toolCalls,
          });
          await executeToolCalls(response!.toolCalls);
          continue;
        }

        // 6. Validate structured final output
        const parsedJson = extractJsonObject(sanitizedContent);
        if (!parsedJson.ok) {
          if (!schemaRepairUsed && modelStepCount < maxSteps) {
            schemaRepairUsed = true;
            messages.push({ role: 'assistant', content: sanitizedContent });
            messages.push({
              role: 'user',
              content: `SCHEMA_REPAIR_REQUEST: Your previous output was not valid JSON (${parsedJson.error}). Return ONLY a valid JSON object matching schema "${outputSchemaId}".`,
            });
            continue;
          }
          throw new ExecutionError(
            'PERMANENT',
            'SCHEMA_VALIDATION_FAILED',
            `Agent returned malformed JSON after bounded recovery: ${parsedJson.error}`,
          );
        }

        const zodSchema = getOutputSchema(outputSchemaId);
        const validated = zodSchema.safeParse(parsedJson.value);
        if (!validated.success) {
          if (!schemaRepairUsed && modelStepCount < maxSteps) {
            schemaRepairUsed = true;
            messages.push({ role: 'assistant', content: sanitizedContent });
            messages.push({
              role: 'user',
              content: `SCHEMA_REPAIR_REQUEST: Output failed schema validation (${validated.error.issues[0]?.message ?? 'invalid schema'}). Return ONLY a valid JSON object matching schema "${outputSchemaId}".`,
            });
            continue;
          }
          throw new ExecutionError(
            'PERMANENT',
            'SCHEMA_VALIDATION_FAILED',
            `Agent output failed "${outputSchemaId}" schema validation: ${validated.error.issues[0]?.message ?? 'invalid output'}`,
          );
        }

        // Safety policy check on structured proposal
        if (outputSchemaId === 'issue_triage') {
          const policyRes = validateTriageProposalPolicy(validated.data as IssueTriageProposal);
          if (!policyRes.ok) {
            throw new ExecutionError(
              'PERMANENT',
              'AGENT_OUTPUT_POLICY_VIOLATION',
              policyRes.violations.join('; '),
            );
          }
        }

        const finalOutput: Record<string, unknown> = {
          ...(validated.data as Record<string, unknown>),
          _agentMeta: {
            provider: response!.provider,
            model: response!.model,
            isMock: response!.isMock,
            outputSchema: outputSchemaId,
            stepCount: modelStepCount + toolCallCount,
            toolCallCount,
            totalTokens: totalTokensUsed,
            liveWritePolicy: 'LIVE_WRITE_APPROVAL_REQUIRED',
          },
        };

        await this.verifyFenceAndWrite(ctx, async (tx) => {
          await tx.agentStep.create({
            data: {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              nodeRunId: ctx.nodeRunId,
              stepIndex: nextStepIndex,
              kind: 'FINAL_OUTPUT',
              status: 'COMPLETED',
              provider: response!.provider,
              model: response!.model,
              isMock: response!.isMock,
              fenceToken: ctx.fenceToken,
              sanitizedOutput: toJsonRecord(finalOutput),
              completedAt: new Date(),
            },
          });
          await appendExecutionEvents(tx, ctx.workspaceId, ctx.runId, [
            {
              type: 'agent.completed',
              payload: {
                nodeId: ctx.nodeId,
                provider: response!.provider,
                model: response!.model,
                isMock: response!.isMock,
                outputSchema: outputSchemaId,
                totalTokens: totalTokensUsed,
                stepCount: modelStepCount + toolCallCount,
                toolCallCount,
              },
            },
          ]);
        });

        return {
          output: finalOutput,
          provider: response!.provider,
          model: response!.model,
          isMock: response!.isMock,
          totalTokens: totalTokensUsed,
          stepCount: modelStepCount + toolCallCount,
          toolCallCount,
        };
      }

      throw new ExecutionError(
        'PERMANENT',
        'AGENT_MAX_STEPS_EXCEEDED',
        `Agent exhausted maxSteps (${maxSteps}) without producing a valid structured final output.`,
      );
    } finally {
      if (mcpClient) {
        await mcpClient.close();
      }
    }
  }
}
