import { randomUUID } from 'node:crypto';
import {
  AtomicQuotaManager,
  DurableAgentRunner,
  type AgentRunnerPolicyConfig,
  type ProviderRegistry,
} from '@flowforge/agent';
import {
  COMPATIBLE_CREDENTIAL_TYPES_BY_NODE,
  CredentialMetadataSchema,
  WorkflowNodeJobPayloadSchema,
  type AiProviderName,
  type CredentialType,
  type EdgeRunState,
  type ExecutionErrorClass,
  type NodeRunStatus,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowRunStatus,
} from '@flowforge/contracts';
import {
  computeEffectRequestDigest,
  computeLogicalEffectKey,
  createDefaultConnectorRegistry,
  type ConnectorPolicy,
  type ConnectorRegistry,
  type CredentialCipher,
  type ResolvedCredential,
  type ValkeyConnectorQuota,
} from '@flowforge/connectors';
import {
  appendExecutionEvents,
  getDbNow,
  lockWorkflowRunForUpdate,
  lockWorkspaceClaimSlot,
  sanitizeErrorMessage,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import {
  DEFAULT_RETRY_POLICY,
  ExecutionError,
  classifyExecutionError,
  createDefaultNodeExecutorRegistry,
  evaluateRetryDecision,
  evaluateWorkflowRunFinalStatus,
  executeNodeWithGuards,
  planFailureStop,
  resolveAfterNodeSuccess,
  type NodeExecutorRegistry,
  type NodeResult,
  type RetryPolicyConfig,
} from '@flowforge/engine';
import type { Logger } from '@flowforge/telemetry';

export interface ClaimedNodeSnapshot {
  readonly workspaceId: string;
  readonly runId: string;
  readonly nodeRunId: string;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly node: WorkflowNode;
  readonly attemptNo: number;
  readonly dispatchGeneration: number;
  readonly fenceToken: bigint;
  readonly runInput: Record<string, unknown>;
  readonly predecessorOutputs: Record<string, Record<string, unknown>>;
  readonly allNodeOutputs: Record<string, Record<string, unknown>>;
  readonly activePredecessorIds: string[];
  readonly maxAttempts: number;
}

export type ProcessJobOutcome =
  | { readonly status: 'completed'; readonly nodeId: string; readonly fenceToken: string }
  | { readonly status: 'retried'; readonly nodeId: string; readonly attemptNo: number }
  | { readonly status: 'failed'; readonly nodeId: string; readonly errorCode: string }
  | { readonly status: 'needs_review'; readonly nodeId: string; readonly errorCode: string }
  | { readonly status: 'cancelled'; readonly nodeId: string }
  | { readonly status: 'deferred'; readonly reason: 'workspace_concurrency_limit' }
  | {
      readonly status: 'skipped';
      readonly reason:
        'invalid_payload' | 'not_found' | 'not_ready' | 'stale_generation' | 'run_terminal';
    }
  | { readonly status: 'stale_rejected'; readonly nodeId: string; readonly fenceToken: string };

export interface WorkflowNodeProcessorOptions {
  readonly prisma: PrismaClient;
  readonly logger: Logger;
  readonly workerId?: string;
  readonly registry?: NodeExecutorRegistry;
  readonly connectorRegistry?: ConnectorRegistry;
  readonly credentialCipher?: CredentialCipher | null;
  readonly connectorQuota?: ValkeyConnectorQuota | null;
  readonly connectorPolicy?: ConnectorPolicy;
  readonly agentRunner?: DurableAgentRunner;
  readonly agentPolicyConfig?: AgentRunnerPolicyConfig;
  readonly agentProviderRegistry?: ProviderRegistry;
  readonly leaseDurationMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly maxConcurrencyPerWorkspace?: number;
  readonly defaultNodeTimeoutMs?: number;
  readonly maxAttempts?: number;
  readonly retryPolicy?: RetryPolicyConfig;
  readonly randomFn?: () => number;
  /**
   * Test-only synchronization hook fired immediately after the atomic DB claim
   * commits and before node logic runs (used in crash-recovery & cancel tests).
   */
  readonly onAfterClaim?: (claim: ClaimedNodeSnapshot) => Promise<void>;
  /**
   * Test-only synchronization hook fired after an Effect transitions to IN_FLIGHT
   * and before the external side effect call runs.
   */
  readonly onAfterEffectInFlight?: (claim: ClaimedNodeSnapshot, effectId: string) => Promise<void>;
  /**
   * Test-only synchronization hook fired immediately after a side-effecting call
   * succeeds externally and before PostgreSQL commits CONFIRMED.
   */
  readonly onAfterEffectSentBeforeCommit?: (
    claim: ClaimedNodeSnapshot,
    effectId: string,
  ) => Promise<void>;
  /**
   * Test-only synchronization hook fired after a durable `agent_steps` completion checkpoint.
   */
  readonly onAfterAgentStepCheckpoint?: (
    claim: ClaimedNodeSnapshot,
    stepIndex: number,
    kind: string,
  ) => Promise<void>;
  /**
   * Test-only synchronization hook fired right before an agent invokes its LLM provider.
   */
  readonly onBeforeAgentProviderCall?: (
    claim: ClaimedNodeSnapshot,
    stepIndex: number,
  ) => Promise<void>;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function extractNodeMaxAttempts(node: WorkflowNode, fallback: number): number {
  const cfg = node.config as { maxRetries?: unknown } | undefined;
  if (
    typeof cfg?.maxRetries === 'number' &&
    Number.isInteger(cfg.maxRetries) &&
    cfg.maxRetries >= 0
  ) {
    return Math.min(10, cfg.maxRetries + 1);
  }
  return fallback;
}

/**
 * Distributed Workflow Node Processor.
 *
 * Security & Reliability Invariants:
 * 1. Validates queue transport payloads strictly via Zod (IDs + generation only).
 * 2. Reloads authoritative state from PostgreSQL — never trusts queue payloads for inputs/state.
 * 3. Canonical lock order: ALWAYS locks `workflow_runs FOR UPDATE` before modifying children.
 * 4. Monotonic `fence_token` incremented on every claim and checked on every heartbeat & commit.
 * 5. Node logic executes strictly OUTSIDE any database transaction.
 * 6. Stale completions (expired lease / bumped fence token / cancelled run) are rejected safely.
 * 7. Fencing protects durable PostgreSQL state transitions; it does NOT claim exactly-once
 *    external API side effects (future connector phases will add an external effect ledger).
 */
export class WorkflowNodeProcessor {
  private readonly prisma: PrismaClient;
  private readonly logger: Logger;
  readonly workerId: string;
  private readonly registry: NodeExecutorRegistry;
  private readonly connectorRegistry: ConnectorRegistry;
  private readonly credentialCipher: CredentialCipher | null;
  private readonly connectorQuota: ValkeyConnectorQuota | null;
  private readonly connectorPolicy: ConnectorPolicy;
  private readonly agentRunner: DurableAgentRunner;
  readonly leaseDurationMs: number;
  readonly heartbeatIntervalMs: number;
  readonly maxConcurrencyPerWorkspace: number;
  readonly defaultNodeTimeoutMs: number;
  readonly maxAttempts: number;
  private readonly retryPolicy: RetryPolicyConfig;
  private readonly randomFn: () => number;
  private readonly onAfterClaim?: WorkflowNodeProcessorOptions['onAfterClaim'];
  private readonly onAfterEffectInFlight?: WorkflowNodeProcessorOptions['onAfterEffectInFlight'];
  private readonly onAfterEffectSentBeforeCommit?: WorkflowNodeProcessorOptions['onAfterEffectSentBeforeCommit'];
  private readonly onAfterAgentStepCheckpoint?: WorkflowNodeProcessorOptions['onAfterAgentStepCheckpoint'];
  private readonly onBeforeAgentProviderCall?: WorkflowNodeProcessorOptions['onBeforeAgentProviderCall'];

  constructor(options: WorkflowNodeProcessorOptions) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.workerId = options.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.registry = options.registry ?? createDefaultNodeExecutorRegistry();
    this.connectorRegistry = options.connectorRegistry ?? createDefaultConnectorRegistry();
    this.credentialCipher = options.credentialCipher ?? null;
    this.connectorQuota = options.connectorQuota ?? null;
    this.connectorPolicy = options.connectorPolicy ?? {
      fixtureModeEnabled: true,
      allowLiveWrites: false,
      httpAllowedHosts: [],
      httpAllowedPorts: [443],
      requestTimeoutMs: options.defaultNodeTimeoutMs ?? 15_000,
    };
    const agentPolicy: AgentRunnerPolicyConfig = options.agentPolicyConfig ?? {
      aiHostedProvidersEnabled: false,
      ollamaEnabled: false,
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      mcpServerEnabled: true,
      globalQuotaLimits: { maxRequestsPerHour: 200, maxTokensPerHour: 200_000 },
      defaultAgentMaxTokens: 8000,
      defaultCallTimeoutMs: 20_000,
      defaultTotalTimeoutMs: 90_000,
    };
    this.agentRunner =
      options.agentRunner ??
      new DurableAgentRunner({
        prisma: options.prisma,
        policyConfig: agentPolicy,
        providerRegistry: options.agentProviderRegistry,
        quotaManager: new AtomicQuotaManager(options.prisma, agentPolicy.globalQuotaLimits),
      });
    this.leaseDurationMs = options.leaseDurationMs ?? 15_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
    this.maxConcurrencyPerWorkspace = options.maxConcurrencyPerWorkspace ?? 2;
    this.defaultNodeTimeoutMs = options.defaultNodeTimeoutMs ?? 15_000;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts;
    this.retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
    this.randomFn = options.randomFn ?? Math.random;
    this.onAfterClaim = options.onAfterClaim;
    this.onAfterEffectInFlight = options.onAfterEffectInFlight;
    this.onAfterEffectSentBeforeCommit = options.onAfterEffectSentBeforeCommit;
    this.onAfterAgentStepCheckpoint = options.onAfterAgentStepCheckpoint;
    this.onBeforeAgentProviderCall = options.onBeforeAgentProviderCall;
  }

  async processJob(rawPayload: unknown): Promise<ProcessJobOutcome> {
    const parsed = WorkflowNodeJobPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      this.logger.warn(
        { event: 'worker_invalid_job_payload', workerId: this.workerId },
        'Rejected invalid workflow node job payload',
      );
      return { status: 'skipped', reason: 'invalid_payload' };
    }

    const payload = parsed.data;
    const claimResult = await this.claimReadyNode(payload);
    if (claimResult.kind !== 'claimed') {
      return claimResult.outcome;
    }

    const claim = claimResult.snapshot;

    if (this.onAfterClaim) {
      await this.onAfterClaim(claim);
    }

    const abortController = new AbortController();
    let leaseLostDuringExecution = false;

    const heartbeatTimer = setInterval(() => {
      void this.renewLease(claim)
        .then((renewed) => {
          if (!renewed) {
            leaseLostDuringExecution = true;
            abortController.abort();
          }
        })
        .catch(() => {
          // Transient DB hiccup during heartbeat: abort cautiously if lease cannot be renewed.
          this.logger.warn(
            {
              event: 'worker_heartbeat_error',
              workerId: this.workerId,
              nodeRunId: claim.nodeRunId,
              fenceToken: claim.fenceToken.toString(),
            },
            'Lease heartbeat renewal failed',
          );
        });
    }, this.heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    let executionResult: NodeResult | undefined;
    let executionError: ExecutionError | undefined;
    let effectContext: { effectId: string; externalRef?: string } | undefined;

    const connector = this.connectorRegistry.get(claim.node.type);

    try {
      if (connector) {
        const connectorRun = await this.executeConnectorNode(
          claim,
          connector,
          abortController.signal,
        );
        executionResult = connectorRun.result;
        effectContext = connectorRun.effectContext;
      } else if (claim.node.type === 'aiAgent') {
        const agentResult = await this.agentRunner.run({
          workspaceId: claim.workspaceId,
          runId: claim.runId,
          nodeRunId: claim.nodeRunId,
          nodeId: claim.nodeId,
          node: claim.node,
          workerId: this.workerId,
          fenceToken: claim.fenceToken,
          runInput: claim.runInput,
          predecessorOutputs: claim.predecessorOutputs,
          signal: abortController.signal,
          resolveApiKey: async (provider: AiProviderName, credentialRef?: string) => {
            if (!credentialRef) return undefined;
            const resolved = await this.resolveCredentialForNode(claim, { credentialRef });
            if (!resolved) return undefined;
            const expectedType =
              provider === 'gemini'
                ? 'GEMINI_API_KEY'
                : provider === 'groq'
                  ? 'GROQ_API_KEY'
                  : null;
            if (expectedType && resolved.type !== expectedType) {
              throw new ExecutionError(
                'PERMANENT',
                'CREDENTIAL_TYPE_MISMATCH',
                `Credential type ${resolved.type} does not match AI provider "${provider}".`,
              );
            }
            const rawKey = resolved.secret.apiKey;
            return typeof rawKey === 'string' && rawKey.trim().length > 0
              ? rawKey.trim()
              : undefined;
          },
          onAfterStepCheckpoint: this.onAfterAgentStepCheckpoint
            ? (stepIndex, kind) => this.onAfterAgentStepCheckpoint!(claim, stepIndex, kind)
            : undefined,
          onBeforeProviderCall: this.onBeforeAgentProviderCall
            ? (stepIndex) => this.onBeforeAgentProviderCall!(claim, stepIndex)
            : undefined,
        });
        executionResult = {
          output: agentResult.output,
          activePorts: ['default'],
        };
      } else {
        executionResult = await executeNodeWithGuards(
          this.registry,
          claim.node,
          {
            workspaceId: claim.workspaceId,
            runId: claim.runId,
            nodeId: claim.nodeId,
            nodeType: claim.node.type,
            attemptNo: claim.attemptNo,
            fenceToken: claim.fenceToken,
            signal: abortController.signal,
            runInput: claim.runInput,
            predecessorOutputs: claim.predecessorOutputs,
            allNodeOutputs: claim.allNodeOutputs,
            activePredecessorIds: claim.activePredecessorIds,
          },
          { defaultTimeoutMs: this.defaultNodeTimeoutMs },
        );
      }
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        '__effectId' in error &&
        typeof (error as { __effectId?: unknown }).__effectId === 'string'
      ) {
        const wrapped = error as { __effectId: string; __inner?: unknown };
        effectContext = { effectId: wrapped.__effectId };
        const inner = wrapped.__inner;
        executionError = leaseLostDuringExecution
          ? new ExecutionError(
              'LEASE_LOST',
              'WORKER_LEASE_LOST',
              'Worker lost lease ownership or run was cancelled during execution.',
            )
          : classifyExecutionError(inner);
      } else {
        executionError = leaseLostDuringExecution
          ? new ExecutionError(
              'LEASE_LOST',
              'WORKER_LEASE_LOST',
              'Worker lost lease ownership or run was cancelled during execution.',
            )
          : classifyExecutionError(error);
      }
    } finally {
      clearInterval(heartbeatTimer);
    }

    return this.commitFencedResult({
      workspaceId: claim.workspaceId,
      runId: claim.runId,
      nodeRunId: claim.nodeRunId,
      nodeId: claim.nodeId,
      attemptNo: claim.attemptNo,
      dispatchGeneration: claim.dispatchGeneration,
      fenceToken: claim.fenceToken,
      workerId: this.workerId,
      maxAttempts: claim.maxAttempts,
      result: executionResult,
      error: executionError,
      effectContext,
    });
  }

  private async resolveCredentialForNode(
    claim: ClaimedNodeSnapshot,
    cfg: Record<string, unknown>,
  ): Promise<ResolvedCredential | undefined> {
    const credRef =
      typeof cfg.credentialRef === 'string' && cfg.credentialRef.trim().length > 0
        ? cfg.credentialRef.trim()
        : null;
    if (!credRef) {
      return undefined;
    }

    const row = await this.prisma.credential.findFirst({
      where: { id: credRef, workspaceId: claim.workspaceId },
    });
    if (!row) {
      throw new ExecutionError(
        'PERMANENT',
        'CREDENTIAL_NOT_FOUND',
        `Credential "${credRef}" was not found in this workspace.`,
      );
    }
    if (row.revokedAt !== null) {
      throw new ExecutionError(
        'PERMANENT',
        'CREDENTIAL_REVOKED',
        `Credential "${row.label}" has been revoked and cannot be used.`,
      );
    }
    const allowedTypes = COMPATIBLE_CREDENTIAL_TYPES_BY_NODE[claim.node.type];
    if (allowedTypes && !allowedTypes.includes(row.type as CredentialType)) {
      throw new ExecutionError(
        'PERMANENT',
        'CREDENTIAL_TYPE_MISMATCH',
        `Credential type ${row.type} is incompatible with node type ${claim.node.type}.`,
      );
    }
    if (!this.credentialCipher) {
      throw new ExecutionError(
        'DEPENDENCY_UNAVAILABLE',
        'VAULT_NOT_CONFIGURED',
        'Credential encryption vault is not configured on this worker.',
      );
    }

    let secret: Record<string, unknown>;
    try {
      secret = this.credentialCipher.decryptSecret(
        {
          ciphertext: Buffer.from(row.ciphertext),
          nonce: Buffer.from(row.nonce),
          authTag: Buffer.from(row.authTag),
          keyVersion: row.keyVersion,
        },
        { workspaceId: claim.workspaceId, credentialId: row.id, type: row.type },
      );
    } catch {
      throw new ExecutionError(
        'PERMANENT',
        'CREDENTIAL_DECRYPT_FAILED',
        'Failed to decrypt credential envelope.',
      );
    }

    const metaParsed = CredentialMetadataSchema.safeParse(row.metadata ?? {});
    return {
      id: row.id,
      workspaceId: claim.workspaceId,
      type: row.type,
      label: row.label,
      isFixture: row.isFixture,
      metadata: metaParsed.success ? metaParsed.data : {},
      secret,
    };
  }

  private async executeConnectorNode(
    claim: ClaimedNodeSnapshot,
    connector: NonNullable<ReturnType<ConnectorRegistry['get']>>,
    signal: AbortSignal,
  ): Promise<{
    result: NodeResult;
    effectContext?: { effectId: string; externalRef?: string };
  }> {
    const cfg = asPlainObject(claim.node.config);
    const credential = await this.resolveCredentialForNode(claim, cfg);
    const transportMode = credential?.isFixture ? 'fixture' : 'live';
    const sideEffecting = connector.isSideEffecting(cfg);

    if (transportMode === 'fixture' && !this.connectorPolicy.fixtureModeEnabled) {
      throw new ExecutionError(
        'PERMANENT',
        'FIXTURE_MODE_DISABLED',
        'Connector fixture mode is disabled on this worker.',
      );
    }

    if (sideEffecting && transportMode === 'live' && !this.connectorPolicy.allowLiveWrites) {
      throw new ExecutionError(
        'PERMANENT',
        'LIVE_WRITE_APPROVAL_REQUIRED',
        `Node "${claim.nodeId}" (${claim.node.type}) would perform a live external write, which is gated until Phase 8 approval workflows.`,
      );
    }

    if (this.connectorQuota) {
      await this.connectorQuota.consumeOrThrow(claim.workspaceId, connector.connectorKind);
    }

    const prev =
      claim.activePredecessorIds.length === 1
        ? (claim.predecessorOutputs[claim.activePredecessorIds[0]!] ?? {})
        : {};
    const refContext = {
      input: claim.runInput,
      prev,
      nodes: claim.allNodeOutputs,
    };

    const action = connector.getActionName(cfg);
    const logicalEffectKey = computeLogicalEffectKey({
      runId: claim.runId,
      nodeRunId: claim.nodeRunId,
      action,
    });

    const nodeTimeoutMs =
      typeof cfg.timeoutMs === 'number' && cfg.timeoutMs > 0
        ? Math.min(cfg.timeoutMs, 60_000)
        : this.connectorPolicy.requestTimeoutMs;
    const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(nodeTimeoutMs)]);

    if (!sideEffecting) {
      const output = await connector.execute(cfg, {
        workspaceId: claim.workspaceId,
        runId: claim.runId,
        nodeId: claim.nodeId,
        logicalEffectKey,
        credential,
        transportMode,
        policy: { ...this.connectorPolicy, requestTimeoutMs: nodeTimeoutMs },
        signal: combinedSignal,
        refContext,
      });
      return { result: { output: output.output, activePorts: ['default'] } };
    }

    // 3-Phase External Effect Protocol for side-effecting connectors:
    // Phase 1: Atomically record INTENT_RECORDED -> IN_FLIGHT under workflow_runs lock.
    const requestDigest = computeEffectRequestDigest({
      connectorKind: connector.connectorKind,
      action,
      target: cfg,
    });

    const prep = await this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkflowRunForUpdate(tx, claim.workspaceId, claim.runId);
      if (!locked) {
        throw new ExecutionError(
          'LEASE_LOST',
          'RUN_LOCK_FAILED',
          'Workflow run not found while recording effect intent.',
        );
      }

      const now = await getDbNow(tx);
      const run = await tx.workflowRun.findUnique({
        where: { id: claim.runId },
        select: { status: true, stopReason: true },
      });
      const nodeRun = await tx.nodeRun.findUnique({ where: { id: claim.nodeRunId } });
      const leaseCheck = await tx.$queryRaw<Array<{ lease_valid: boolean }>>`
        SELECT ("lease_until" IS NOT NULL AND "lease_until" > NOW()) AS "lease_valid"
        FROM "node_runs"
        WHERE "id" = ${claim.nodeRunId}::uuid
      `;
      const leaseValid = leaseCheck[0]?.lease_valid === true;

      if (
        !run ||
        !nodeRun ||
        nodeRun.status !== 'RUNNING' ||
        nodeRun.leaseOwner !== this.workerId ||
        nodeRun.fenceToken !== claim.fenceToken ||
        !leaseValid ||
        run.status === 'CANCEL_REQUESTED' ||
        run.stopReason !== null
      ) {
        throw new ExecutionError(
          'LEASE_LOST',
          'LEASE_LOST_BEFORE_EFFECT_SEND',
          'Worker lost lease or run was cancelled before dispatching external effect.',
        );
      }

      const existing = await tx.effect.findUnique({
        where: {
          workspaceId_logicalEffectKey: {
            workspaceId: claim.workspaceId,
            logicalEffectKey,
          },
        },
      });

      if (existing) {
        if (existing.requestDigest !== requestDigest) {
          throw new ExecutionError(
            'PERMANENT',
            'EFFECT_REQUEST_DIGEST_CONFLICT',
            'Logical effect key already recorded with a different request payload.',
          );
        }
        if (existing.status === 'CONFIRMED') {
          return {
            kind: 'already_confirmed' as const,
            effectId: existing.id,
            externalRef: existing.externalRef ?? undefined,
            output: asPlainObject(existing.outcome),
          };
        }
        if (existing.status === 'NEEDS_REVIEW' || existing.status === 'IN_FLIGHT') {
          throw new ExecutionError(
            'UNKNOWN_UNSAFE',
            'EFFECT_ALREADY_IN_FLIGHT_OR_REVIEW',
            `Effect "${logicalEffectKey}" is already ${existing.status}; refusing blind resend.`,
          );
        }

        const updated = await tx.effect.update({
          where: { id: existing.id },
          data: {
            status: 'IN_FLIGHT',
            sentAt: now,
            errorCode: null,
            errorMessage: null,
          },
        });
        await appendExecutionEvents(tx, claim.workspaceId, claim.runId, [
          {
            type: 'effect.in_flight',
            payload: {
              effectId: updated.id,
              nodeId: claim.nodeId,
              logicalEffectKey,
              connectorKind: connector.connectorKind,
              action,
              transportMode,
              retry: true,
            },
          },
        ]);
        return { kind: 'proceed' as const, effectId: updated.id };
      }

      const created = await tx.effect.create({
        data: {
          workspaceId: claim.workspaceId,
          runId: claim.runId,
          nodeRunId: claim.nodeRunId,
          logicalEffectKey,
          connectorKind: connector.connectorKind,
          action,
          transportMode,
          requestDigest,
          status: 'INTENT_RECORDED',
          sanitizedMeta: {
            nodeId: claim.nodeId,
            credentialId: credential?.id ?? null,
            credentialLabel: credential?.label ?? null,
          } as Prisma.InputJsonValue,
        },
      });

      await tx.effect.update({
        where: { id: created.id },
        data: { status: 'IN_FLIGHT', sentAt: now },
      });

      await appendExecutionEvents(tx, claim.workspaceId, claim.runId, [
        {
          type: 'effect.intent_recorded',
          payload: {
            effectId: created.id,
            nodeId: claim.nodeId,
            logicalEffectKey,
            connectorKind: connector.connectorKind,
            action,
            transportMode,
          },
        },
        {
          type: 'effect.in_flight',
          payload: {
            effectId: created.id,
            nodeId: claim.nodeId,
            logicalEffectKey,
            connectorKind: connector.connectorKind,
            action,
            transportMode,
          },
        },
      ]);

      return { kind: 'proceed' as const, effectId: created.id };
    });

    if (prep.kind === 'already_confirmed') {
      return {
        result: { output: prep.output, activePorts: ['default'] },
        effectContext: { effectId: prep.effectId, externalRef: prep.externalRef },
      };
    }

    if (this.onAfterEffectInFlight) {
      await this.onAfterEffectInFlight(claim, prep.effectId);
    }

    // Phase 2: External side-effect call executes strictly OUTSIDE any DB transaction.
    let output;
    try {
      output = await connector.execute(cfg, {
        workspaceId: claim.workspaceId,
        runId: claim.runId,
        nodeId: claim.nodeId,
        logicalEffectKey,
        credential,
        transportMode,
        policy: { ...this.connectorPolicy, requestTimeoutMs: nodeTimeoutMs },
        signal: combinedSignal,
        refContext,
      });
    } catch (inner) {
      const wrapped = { __effectId: prep.effectId, __inner: inner };
      throw wrapped;
    }

    if (this.onAfterEffectSentBeforeCommit) {
      await this.onAfterEffectSentBeforeCommit(claim, prep.effectId);
    }

    // Phase 3: Fenced commit transitions Effect -> CONFIRMED atomically with NodeRun -> SUCCEEDED.
    return {
      result: { output: output.output, activePorts: ['default'] },
      effectContext: { effectId: prep.effectId, externalRef: output.externalRef },
    };
  }

  private async claimReadyNode(payload: {
    workspaceId: string;
    runId: string;
    nodeRunId: string;
    dispatchGeneration: number;
  }): Promise<
    | { kind: 'claimed'; snapshot: ClaimedNodeSnapshot }
    | { kind: 'not_claimed'; outcome: ProcessJobOutcome }
  > {
    return this.prisma.$transaction(async (tx) => {
      // Canonical lock order for claims:
      // 1. Workspace-scoped advisory lock (serializes active count + claim across runs & workers)
      // 2. Parent workflow_runs row lock
      await lockWorkspaceClaimSlot(tx, payload.workspaceId);
      const locked = await lockWorkflowRunForUpdate(tx, payload.workspaceId, payload.runId);
      if (!locked) {
        return { kind: 'not_claimed', outcome: { status: 'skipped', reason: 'not_found' } };
      }

      const now = await getDbNow(tx);
      const run = await tx.workflowRun.findUnique({
        where: { id: payload.runId },
        include: {
          workflowVersion: { select: { definition: true } },
        },
      });
      const nodeRun = await tx.nodeRun.findUnique({
        where: { id: payload.nodeRunId },
      });

      if (!run || !nodeRun || nodeRun.runId !== run.id) {
        return { kind: 'not_claimed', outcome: { status: 'skipped', reason: 'not_found' } };
      }

      if (
        run.status === 'SUCCEEDED' ||
        run.status === 'FAILED' ||
        run.status === 'CANCELLED' ||
        run.status === 'NEEDS_REVIEW'
      ) {
        return { kind: 'not_claimed', outcome: { status: 'skipped', reason: 'run_terminal' } };
      }

      if (nodeRun.dispatchGeneration !== payload.dispatchGeneration) {
        return { kind: 'not_claimed', outcome: { status: 'skipped', reason: 'stale_generation' } };
      }

      if (nodeRun.status !== 'READY') {
        return { kind: 'not_claimed', outcome: { status: 'skipped', reason: 'not_ready' } };
      }

      // If cancellation or failure-stop occurred before claim, cancel instead of executing.
      if (run.status === 'CANCEL_REQUESTED' || run.stopReason !== null) {
        await tx.nodeRun.update({
          where: { id: nodeRun.id },
          data: {
            status: 'CANCELLED',
            completedAt: now,
          },
        });

        const allNodes = await tx.nodeRun.findMany({
          where: { runId: run.id },
          select: { status: true },
        });
        const finalStatus = evaluateWorkflowRunFinalStatus({
          currentRunStatus: run.status as WorkflowRunStatus,
          stopReason: run.stopReason,
          nodeStatuses: allNodes.map((n) => n.status),
        });

        const events: Array<{ type: string; payload: Record<string, unknown> }> = [
          {
            type: 'node.cancelled',
            payload: {
              nodeId: nodeRun.nodeId,
              nodeRunId: nodeRun.id,
              reason: 'stopped_before_claim',
            },
          },
        ];
        if (finalStatus) {
          await tx.workflowRun.update({
            where: { id: run.id },
            data: { status: finalStatus, completedAt: now },
          });
          events.push({
            type: `run.${finalStatus.toLowerCase()}`,
            payload: { reason: run.stopReason },
          });
        }
        await appendExecutionEvents(tx, payload.workspaceId, run.id, events);
        return {
          kind: 'not_claimed',
          outcome: { status: 'cancelled', nodeId: nodeRun.nodeId },
        };
      }

      // Per-workspace active concurrency guard (defers without consuming retry budget).
      const activeWorkspaceRows = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS "cnt"
        FROM "node_runs"
        WHERE "workspace_id" = ${payload.workspaceId}::uuid
          AND "status" = 'RUNNING'::"NodeRunStatus"
          AND "lease_until" > NOW()
      `;
      const activeCount = activeWorkspaceRows[0]?.cnt ?? 0;
      if (activeCount >= this.maxConcurrencyPerWorkspace) {
        const deferAt = new Date(now.getTime() + 250);
        await tx.nodeRun.update({
          where: { id: nodeRun.id },
          data: {
            status: 'RETRY_WAIT',
            nextAttemptAt: deferAt,
          },
        });
        await appendExecutionEvents(tx, payload.workspaceId, run.id, [
          {
            type: 'node.deferred',
            payload: {
              nodeId: nodeRun.nodeId,
              nodeRunId: nodeRun.id,
              reason: 'workspace_concurrency_limit',
              nextAttemptAt: deferAt.toISOString(),
            },
          },
        ]);
        return {
          kind: 'not_claimed',
          outcome: { status: 'deferred', reason: 'workspace_concurrency_limit' },
        };
      }

      const definition = run.workflowVersion.definition as unknown as WorkflowDefinition;
      const nodeDef = definition.nodes.find((n) => n.id === nodeRun.nodeId);
      if (!nodeDef) {
        await tx.nodeRun.update({
          where: { id: nodeRun.id },
          data: {
            status: 'FAILED',
            errorClass: 'PERMANENT',
            errorCode: 'NODE_DEFINITION_MISSING',
            errorMessage: `Node "${nodeRun.nodeId}" missing from workflow version snapshot.`,
            completedAt: now,
          },
        });
        await tx.workflowRun.update({
          where: { id: run.id },
          data: {
            status: 'FAILED',
            stopReason: 'NODE_FAILED',
            errorCode: 'NODE_DEFINITION_MISSING',
            completedAt: now,
          },
        });
        return {
          kind: 'not_claimed',
          outcome: {
            status: 'failed',
            nodeId: nodeRun.nodeId,
            errorCode: 'NODE_DEFINITION_MISSING',
          },
        };
      }

      const nextFenceToken = nodeRun.fenceToken + 1n;
      const nextAttemptNo = nodeRun.attemptCount + 1;
      const leaseUntil = new Date(now.getTime() + this.leaseDurationMs);

      await tx.nodeRun.update({
        where: { id: nodeRun.id },
        data: {
          status: 'RUNNING',
          fenceToken: nextFenceToken,
          attemptCount: nextAttemptNo,
          leaseOwner: this.workerId,
          leaseUntil,
          nextAttemptAt: null,
          startedAt: nodeRun.startedAt ?? now,
        },
      });

      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      if (run.status === 'QUEUED') {
        await tx.workflowRun.update({
          where: { id: run.id },
          data: {
            status: 'RUNNING',
            startedAt: run.startedAt ?? now,
          },
        });
        events.push({ type: 'run.started', payload: { runId: run.id } });
      }

      await tx.nodeAttempt.create({
        data: {
          workspaceId: payload.workspaceId,
          runId: run.id,
          nodeRunId: nodeRun.id,
          attemptNo: nextAttemptNo,
          dispatchGeneration: nodeRun.dispatchGeneration,
          fenceToken: nextFenceToken,
          workerId: this.workerId,
          status: 'RUNNING',
          startedAt: now,
        },
      });

      events.push({
        type: 'node.claimed',
        payload: {
          nodeId: nodeRun.nodeId,
          nodeRunId: nodeRun.id,
          attemptNo: nextAttemptNo,
          dispatchGeneration: nodeRun.dispatchGeneration,
          fenceToken: nextFenceToken.toString(),
          workerId: this.workerId,
          leaseUntil: leaseUntil.toISOString(),
        },
      });

      await appendExecutionEvents(tx, payload.workspaceId, run.id, events);

      // Build immutable predecessor input snapshot strictly from ACTIVE edges & succeeded nodes.
      const [allNodeRuns, allEdgeRuns] = await Promise.all([
        tx.nodeRun.findMany({
          where: { runId: run.id },
          select: { nodeId: true, status: true, output: true },
        }),
        tx.edgeRun.findMany({
          where: { runId: run.id },
          select: { fromNodeId: true, toNodeId: true, state: true },
        }),
      ]);

      const allNodeOutputs: Record<string, Record<string, unknown>> = {};
      for (const n of allNodeRuns) {
        if (n.status === 'SUCCEEDED' && n.output !== null) {
          allNodeOutputs[n.nodeId] = asPlainObject(n.output);
        }
      }

      const activePredecessorSet = new Set<string>();
      for (const edge of allEdgeRuns) {
        if (edge.toNodeId === nodeRun.nodeId && edge.state === 'ACTIVE') {
          activePredecessorSet.add(edge.fromNodeId);
        }
      }
      const activePredecessorIds = Array.from(activePredecessorSet).sort();
      const predecessorOutputs: Record<string, Record<string, unknown>> = {};
      for (const predId of activePredecessorIds) {
        if (allNodeOutputs[predId]) {
          predecessorOutputs[predId] = allNodeOutputs[predId]!;
        }
      }

      return {
        kind: 'claimed',
        snapshot: {
          workspaceId: payload.workspaceId,
          runId: run.id,
          nodeRunId: nodeRun.id,
          nodeId: nodeRun.nodeId,
          nodeType: nodeRun.nodeType,
          node: nodeDef,
          attemptNo: nextAttemptNo,
          dispatchGeneration: nodeRun.dispatchGeneration,
          fenceToken: nextFenceToken,
          runInput: asPlainObject(run.input),
          predecessorOutputs,
          allNodeOutputs,
          activePredecessorIds,
          maxAttempts: extractNodeMaxAttempts(nodeDef, this.maxAttempts),
        },
      };
    });
  }

  /**
   * Conditional lease heartbeat renewal using authoritative DB time (`NOW()`).
   * Returns `false` if lease was lost, expired, reassigned, or run entered a stop state.
   */
  async renewLease(claim: {
    workspaceId: string;
    runId: string;
    nodeRunId: string;
    fenceToken: bigint;
  }): Promise<boolean> {
    const leaseSeconds = Math.max(0.5, this.leaseDurationMs / 1000);
    const updated = await this.prisma.$executeRaw`
      UPDATE "node_runs" n
      SET
        "lease_until" = NOW() + make_interval(secs => ${leaseSeconds}),
        "updated_at" = NOW()
      FROM "workflow_runs" r
      WHERE n."id" = ${claim.nodeRunId}::uuid
        AND n."run_id" = r."id"
        AND r."workspace_id" = ${claim.workspaceId}::uuid
        AND n."status" = 'RUNNING'::"NodeRunStatus"
        AND n."fence_token" = ${claim.fenceToken}
        AND n."lease_owner" = ${this.workerId}
        AND n."lease_until" > NOW()
        AND r."status" NOT IN ('CANCEL_REQUESTED'::"WorkflowRunStatus", 'CANCELLED'::"WorkflowRunStatus", 'FAILED'::"WorkflowRunStatus", 'SUCCEEDED'::"WorkflowRunStatus", 'NEEDS_REVIEW'::"WorkflowRunStatus")
    `;
    return updated === 1;
  }

  /**
   * Fenced transactional completion commit. Exposed publicly so tests can directly
   * verify that stale completions carrying an old `fenceToken` are rejected safely.
   */
  async commitFencedResult(input: {
    workspaceId: string;
    runId: string;
    nodeRunId: string;
    nodeId: string;
    attemptNo: number;
    dispatchGeneration: number;
    fenceToken: bigint;
    workerId: string;
    maxAttempts: number;
    result?: NodeResult;
    error?: ExecutionError;
    effectContext?: { effectId: string; externalRef?: string };
  }): Promise<ProcessJobOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkflowRunForUpdate(tx, input.workspaceId, input.runId);
      if (!locked) {
        return {
          status: 'stale_rejected',
          nodeId: input.nodeId,
          fenceToken: input.fenceToken.toString(),
        };
      }

      const now = await getDbNow(tx);
      const run = await tx.workflowRun.findUnique({
        where: { id: input.runId },
        select: { id: true, status: true, stopReason: true, errorCode: true, errorMessage: true },
      });
      const nodeRun = await tx.nodeRun.findUnique({
        where: { id: input.nodeRunId },
      });

      const leaseCheckRows = await tx.$queryRaw<Array<{ lease_valid: boolean }>>`
        SELECT ("lease_until" IS NOT NULL AND "lease_until" > NOW()) AS "lease_valid"
        FROM "node_runs"
        WHERE "id" = ${input.nodeRunId}::uuid
      `;
      const leaseValid = leaseCheckRows[0]?.lease_valid === true;

      const runIsTerminal =
        !run ||
        run.status === 'SUCCEEDED' ||
        run.status === 'FAILED' ||
        run.status === 'CANCELLED' ||
        run.status === 'NEEDS_REVIEW';

      // Fencing check: require RUNNING status, non-terminal run, matching lease owner,
      // matching fence token, matching dispatch generation, AND unexpired DB-time lease.
      if (
        runIsTerminal ||
        !nodeRun ||
        nodeRun.status !== 'RUNNING' ||
        nodeRun.leaseOwner !== input.workerId ||
        nodeRun.fenceToken !== input.fenceToken ||
        nodeRun.dispatchGeneration !== input.dispatchGeneration ||
        !leaseValid
      ) {
        const rejectionReason = runIsTerminal
          ? 'run_terminal_or_missing'
          : !nodeRun
            ? 'node_missing'
            : nodeRun.status !== 'RUNNING'
              ? 'node_not_running'
              : nodeRun.leaseOwner !== input.workerId
                ? 'lease_owner_mismatch'
                : nodeRun.fenceToken !== input.fenceToken
                  ? 'fence_token_mismatch'
                  : nodeRun.dispatchGeneration !== input.dispatchGeneration
                    ? 'dispatch_generation_mismatch'
                    : 'lease_expired';

        this.logger.warn(
          {
            event: 'worker_stale_commit_rejected',
            rejectionReason,
            workerId: input.workerId,
            runId: input.runId,
            nodeRunId: input.nodeRunId,
            claimedFenceToken: input.fenceToken.toString(),
            currentFenceToken: nodeRun?.fenceToken.toString() ?? null,
            claimedGeneration: input.dispatchGeneration,
            currentGeneration: nodeRun?.dispatchGeneration ?? null,
            leaseValid,
            currentStatus: nodeRun?.status ?? null,
          },
          'Rejected stale or expired worker completion commit',
        );
        return {
          status: 'stale_rejected',
          nodeId: input.nodeId,
          fenceToken: input.fenceToken.toString(),
        };
      }

      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];

      // Cancellation handling: NEVER mask an unresolved or already-confirmed external effect.
      if (run.status === 'CANCEL_REQUESTED' || run.stopReason === 'USER_CANCELLED') {
        if (input.effectContext) {
          if (input.result && !input.error) {
            // External mutation succeeded before cancellation finished; record CONFIRMED truthfully.
            await tx.effect.updateMany({
              where: {
                id: input.effectContext.effectId,
                workspaceId: input.workspaceId,
                runId: run.id,
              },
              data: {
                status: 'CONFIRMED',
                externalRef: input.effectContext.externalRef ?? null,
                outcome: input.result.output as Prisma.InputJsonValue,
                resolvedAt: now,
                errorCode: null,
                errorMessage: null,
              },
            });
            await tx.nodeAttempt.updateMany({
              where: { nodeRunId: nodeRun.id, fenceToken: input.fenceToken },
              data: { status: 'SUCCEEDED', completedAt: now },
            });
            await tx.nodeRun.update({
              where: { id: nodeRun.id },
              data: {
                status: 'SUCCEEDED',
                output: input.result.output as Prisma.InputJsonValue,
                leaseOwner: null,
                leaseUntil: null,
                errorClass: null,
                errorCode: null,
                errorMessage: null,
                completedAt: now,
              },
            });
            events.push(
              {
                type: 'effect.confirmed',
                payload: {
                  effectId: input.effectContext.effectId,
                  nodeId: nodeRun.nodeId,
                  externalRef: input.effectContext.externalRef ?? null,
                  duringCancellation: true,
                },
              },
              {
                type: 'node.succeeded',
                payload: {
                  nodeId: nodeRun.nodeId,
                  nodeRunId: nodeRun.id,
                  attemptNo: input.attemptNo,
                  fenceToken: input.fenceToken.toString(),
                  duringCancellation: true,
                },
              },
            );
            const allNodesAfter = await tx.nodeRun.findMany({
              where: { runId: run.id },
              select: { status: true },
            });
            const finalStatusAfter = evaluateWorkflowRunFinalStatus({
              currentRunStatus: run.status as WorkflowRunStatus,
              stopReason: run.stopReason,
              nodeStatuses: allNodesAfter.map((n) => n.status),
            });
            if (finalStatusAfter) {
              await tx.workflowRun.update({
                where: { id: run.id },
                data: { status: finalStatusAfter, completedAt: now },
              });
              events.push({
                type: `run.${finalStatusAfter.toLowerCase()}`,
                payload: { reason: run.stopReason },
              });
            }
            await appendExecutionEvents(tx, input.workspaceId, run.id, events);
            return {
              status: 'completed',
              nodeId: nodeRun.nodeId,
              fenceToken: input.fenceToken.toString(),
            };
          }

          const cancelErr =
            input.error ??
            new ExecutionError(
              'UNKNOWN_UNSAFE',
              'EFFECT_INTERRUPTED_BY_CANCELLATION',
              'External effect was interrupted during cancellation; outcome is uncertain.',
            );
          const cleanPreSend =
            cancelErr.errorClass === 'PERMANENT' ||
            cancelErr.errorClass === 'TRANSIENT' ||
            cancelErr.errorClass === 'DEPENDENCY_UNAVAILABLE';
          const sanitizedCancelMsg = sanitizeErrorMessage(cancelErr.message);

          if (!cleanPreSend) {
            await tx.effect.updateMany({
              where: {
                id: input.effectContext.effectId,
                workspaceId: input.workspaceId,
                runId: run.id,
              },
              data: {
                status: 'NEEDS_REVIEW',
                errorCode: cancelErr.code.slice(0, 64),
                errorMessage: sanitizedCancelMsg,
              },
            });
            await tx.nodeAttempt.updateMany({
              where: { nodeRunId: nodeRun.id, fenceToken: input.fenceToken },
              data: {
                status: cancelErr.errorClass === 'TIMEOUT' ? 'TIMED_OUT' : 'CANCELLED',
                errorClass: cancelErr.errorClass as ExecutionErrorClass,
                errorCode: cancelErr.code.slice(0, 64),
                errorMessage: sanitizedCancelMsg,
                completedAt: now,
              },
            });
            await tx.nodeRun.update({
              where: { id: nodeRun.id },
              data: {
                status: 'NEEDS_REVIEW',
                leaseOwner: null,
                leaseUntil: null,
                nextAttemptAt: null,
                errorClass: 'UNKNOWN_UNSAFE',
                errorCode: cancelErr.code.slice(0, 64),
                errorMessage: sanitizedCancelMsg,
                completedAt: now,
              },
            });
            const stopReason = 'EFFECT_NEEDS_REVIEW';
            await tx.workflowRun.update({
              where: { id: run.id },
              data: {
                stopReason,
                errorCode: cancelErr.code.slice(0, 64),
                errorMessage: sanitizedCancelMsg,
              },
            });
            const siblings = await tx.nodeRun.findMany({
              where: { runId: run.id },
              select: { nodeId: true, status: true },
            });
            const toCancel = planFailureStop(
              siblings.map((n) => ({ nodeId: n.nodeId, status: n.status as NodeRunStatus })),
            );
            if (toCancel.length > 0) {
              await tx.nodeRun.updateMany({
                where: { runId: run.id, nodeId: { in: toCancel } },
                data: { status: 'CANCELLED', nextAttemptAt: null, completedAt: now },
              });
            }
            events.push(
              {
                type: 'effect.needs_review',
                payload: {
                  effectId: input.effectContext.effectId,
                  nodeId: nodeRun.nodeId,
                  errorClass: cancelErr.errorClass,
                  errorCode: cancelErr.code,
                  duringCancellation: true,
                },
              },
              {
                type: 'node.needs_review',
                payload: {
                  nodeId: nodeRun.nodeId,
                  nodeRunId: nodeRun.id,
                  errorCode: cancelErr.code,
                  cancelledNodeIds: toCancel,
                },
              },
            );
            const allNodesAfter = await tx.nodeRun.findMany({
              where: { runId: run.id },
              select: { status: true },
            });
            const finalStatusAfter = evaluateWorkflowRunFinalStatus({
              currentRunStatus: run.status as WorkflowRunStatus,
              stopReason,
              nodeStatuses: allNodesAfter.map((n) => n.status),
            });
            if (finalStatusAfter) {
              await tx.workflowRun.update({
                where: { id: run.id },
                data: { status: finalStatusAfter, completedAt: now },
              });
              events.push({
                type: `run.${finalStatusAfter.toLowerCase()}`,
                payload: { reason: stopReason, errorCode: cancelErr.code },
              });
            }
            await appendExecutionEvents(tx, input.workspaceId, run.id, events);
            return { status: 'needs_review', nodeId: nodeRun.nodeId, errorCode: cancelErr.code };
          }

          await tx.effect.updateMany({
            where: {
              id: input.effectContext.effectId,
              workspaceId: input.workspaceId,
              runId: run.id,
            },
            data: {
              status: 'DEFINITELY_FAILED',
              errorCode: cancelErr.code.slice(0, 64),
              errorMessage: sanitizedCancelMsg,
              resolvedAt: now,
            },
          });
        }

        await tx.nodeAttempt.updateMany({
          where: { nodeRunId: nodeRun.id, fenceToken: input.fenceToken },
          data: {
            status: 'CANCELLED',
            errorClass: 'CANCELLED',
            errorCode: 'RUN_CANCELLED',
            errorMessage: 'Run cancellation completed while node was in flight.',
            completedAt: now,
          },
        });
        await tx.nodeRun.update({
          where: { id: nodeRun.id },
          data: {
            status: 'CANCELLED',
            leaseOwner: null,
            leaseUntil: null,
            completedAt: now,
            errorClass: 'CANCELLED',
            errorCode: 'RUN_CANCELLED',
          },
        });
        events.push({
          type: 'node.cancelled',
          payload: {
            nodeId: nodeRun.nodeId,
            nodeRunId: nodeRun.id,
            attemptNo: input.attemptNo,
            fenceToken: input.fenceToken.toString(),
          },
        });

        const allNodes = await tx.nodeRun.findMany({
          where: { runId: run.id },
          select: { status: true },
        });
        const finalStatus = evaluateWorkflowRunFinalStatus({
          currentRunStatus: run.status as WorkflowRunStatus,
          stopReason: run.stopReason,
          nodeStatuses: allNodes.map((n) => n.status),
        });
        if (finalStatus) {
          await tx.workflowRun.update({
            where: { id: run.id },
            data: { status: finalStatus, completedAt: now },
          });
          events.push({
            type: `run.${finalStatus.toLowerCase()}`,
            payload: { reason: run.stopReason },
          });
        }
        await appendExecutionEvents(tx, input.workspaceId, run.id, events);
        return { status: 'cancelled', nodeId: nodeRun.nodeId };
      }

      if (input.result && !input.error) {
        if (input.effectContext) {
          await tx.effect.updateMany({
            where: {
              id: input.effectContext.effectId,
              workspaceId: input.workspaceId,
              runId: run.id,
            },
            data: {
              status: 'CONFIRMED',
              externalRef: input.effectContext.externalRef ?? null,
              outcome: input.result.output as Prisma.InputJsonValue,
              resolvedAt: now,
              errorCode: null,
              errorMessage: null,
            },
          });
          events.push({
            type: 'effect.confirmed',
            payload: {
              effectId: input.effectContext.effectId,
              nodeId: nodeRun.nodeId,
              externalRef: input.effectContext.externalRef ?? null,
            },
          });
        }

        await tx.nodeAttempt.updateMany({
          where: { nodeRunId: nodeRun.id, fenceToken: input.fenceToken },
          data: {
            status: 'SUCCEEDED',
            completedAt: now,
          },
        });

        await tx.nodeRun.update({
          where: { id: nodeRun.id },
          data: {
            status: 'SUCCEEDED',
            output: input.result.output as Prisma.InputJsonValue,
            leaseOwner: null,
            leaseUntil: null,
            errorClass: null,
            errorCode: null,
            errorMessage: null,
            completedAt: now,
          },
        });

        events.push({
          type: 'node.succeeded',
          payload: {
            nodeId: nodeRun.nodeId,
            nodeRunId: nodeRun.id,
            attemptNo: input.attemptNo,
            fenceToken: input.fenceToken.toString(),
            activePorts: input.result.activePorts,
          },
        });

        // Resolve downstream edges and nodes using pure DAG runtime logic.
        const [allNodes, allEdges] = await Promise.all([
          tx.nodeRun.findMany({
            where: { runId: run.id },
            select: { id: true, nodeId: true, status: true, dispatchGeneration: true },
          }),
          tx.edgeRun.findMany({
            where: { runId: run.id },
            select: { id: true, fromNodeId: true, toNodeId: true, port: true, state: true },
          }),
        ]);

        const resolution = resolveAfterNodeSuccess({
          nodes: allNodes.map((n) => ({ nodeId: n.nodeId, status: n.status as NodeRunStatus })),
          edges: allEdges.map((e) => ({
            fromNodeId: e.fromNodeId,
            toNodeId: e.toNodeId,
            port: e.port,
            state: e.state as EdgeRunState,
          })),
          completedNodeId: nodeRun.nodeId,
          activePorts: input.result.activePorts,
          runStopActive: run.stopReason !== null,
        });

        for (const edgeUpdate of resolution.edgeUpdates) {
          await tx.edgeRun.updateMany({
            where: {
              runId: run.id,
              fromNodeId: edgeUpdate.fromNodeId,
              toNodeId: edgeUpdate.toNodeId,
              port: edgeUpdate.port,
            },
            data: { state: edgeUpdate.state, resolvedAt: now },
          });
        }

        const nodeByLogicalId = new Map(allNodes.map((n) => [n.nodeId, n]));

        for (const skippedId of resolution.newlySkippedNodeIds) {
          const target = nodeByLogicalId.get(skippedId);
          if (!target) continue;
          await tx.nodeRun.update({
            where: { id: target.id },
            data: { status: 'SKIPPED', completedAt: now },
          });
          events.push({
            type: 'node.skipped',
            payload: { nodeId: skippedId, nodeRunId: target.id },
          });
        }

        for (const cancelledId of resolution.newlyCancelledNodeIds) {
          const target = nodeByLogicalId.get(cancelledId);
          if (!target) continue;
          await tx.nodeRun.update({
            where: { id: target.id },
            data: { status: 'CANCELLED', completedAt: now },
          });
          events.push({
            type: 'node.cancelled',
            payload: { nodeId: cancelledId, nodeRunId: target.id, reason: 'run_stopping' },
          });
        }

        for (const readyId of resolution.newlyReadyNodeIds) {
          const target = nodeByLogicalId.get(readyId);
          if (!target) continue;
          await tx.nodeRun.update({
            where: { id: target.id },
            data: { status: 'READY' },
          });
          await tx.outbox.create({
            data: {
              workspaceId: input.workspaceId,
              runId: run.id,
              nodeRunId: target.id,
              kind: 'DISPATCH_NODE',
              dispatchGeneration: target.dispatchGeneration,
              status: 'PENDING',
              availableAt: now,
            },
          });
          events.push({
            type: 'node.ready',
            payload: {
              nodeId: readyId,
              nodeRunId: target.id,
              dispatchGeneration: target.dispatchGeneration,
            },
          });
        }

        const finalNodes = await tx.nodeRun.findMany({
          where: { runId: run.id },
          select: { status: true },
        });
        const finalStatus = evaluateWorkflowRunFinalStatus({
          currentRunStatus: run.status as WorkflowRunStatus,
          stopReason: run.stopReason,
          nodeStatuses: finalNodes.map((n) => n.status),
        });
        if (finalStatus) {
          await tx.workflowRun.update({
            where: { id: run.id },
            data: { status: finalStatus, completedAt: now },
          });
          events.push({
            type: `run.${finalStatus.toLowerCase()}`,
            payload: { runId: run.id },
          });
        }

        await appendExecutionEvents(tx, input.workspaceId, run.id, events);
        return {
          status: 'completed',
          nodeId: nodeRun.nodeId,
          fenceToken: input.fenceToken.toString(),
        };
      }

      // Failure / timeout / lease-lost path.
      const err =
        input.error ??
        new ExecutionError('PERMANENT', 'UNKNOWN_NODE_FAILURE', 'Node execution failed.');
      const sanitizedMsg = sanitizeErrorMessage(err.message);
      const attemptStatus =
        err.errorClass === 'TIMEOUT'
          ? 'TIMED_OUT'
          : err.errorClass === 'LEASE_LOST'
            ? 'LEASE_LOST'
            : err.errorClass === 'CANCELLED'
              ? 'CANCELLED'
              : 'FAILED';

      await tx.nodeAttempt.updateMany({
        where: { nodeRunId: nodeRun.id, fenceToken: input.fenceToken },
        data: {
          status: attemptStatus,
          errorClass: err.errorClass as ExecutionErrorClass,
          errorCode: err.code.slice(0, 64),
          errorMessage: sanitizedMsg,
          completedAt: now,
        },
      });

      // Side-effecting failure handling:
      // - UNKNOWN_UNSAFE or TIMEOUT -> NEEDS_REVIEW (never blindly retry, never mask as CANCELLED).
      // - Clean failure (PERMANENT/TRANSIENT before delivery) -> DEFINITELY_FAILED.
      // - LEASE_LOST -> leave Effect IN_FLIGHT for scheduler read-only reconciliation.
      if (input.effectContext) {
        const ambiguousEffect = err.errorClass === 'UNKNOWN_UNSAFE' || err.errorClass === 'TIMEOUT';
        if (ambiguousEffect) {
          await tx.effect.updateMany({
            where: {
              id: input.effectContext.effectId,
              workspaceId: input.workspaceId,
              runId: run.id,
            },
            data: {
              status: 'NEEDS_REVIEW',
              errorCode: err.code.slice(0, 64),
              errorMessage: sanitizedMsg,
            },
          });
          await tx.nodeRun.update({
            where: { id: nodeRun.id },
            data: {
              status: 'NEEDS_REVIEW',
              leaseOwner: null,
              leaseUntil: null,
              nextAttemptAt: null,
              errorClass: err.errorClass as ExecutionErrorClass,
              errorCode: err.code.slice(0, 64),
              errorMessage: sanitizedMsg,
              completedAt: now,
            },
          });

          const stopReason = 'EFFECT_NEEDS_REVIEW';
          await tx.workflowRun.update({
            where: { id: run.id },
            data: {
              stopReason,
              errorCode: err.code.slice(0, 64),
              errorMessage: sanitizedMsg,
            },
          });

          const siblingNodes = await tx.nodeRun.findMany({
            where: { runId: run.id },
            select: { nodeId: true, status: true },
          });
          const toCancel = planFailureStop(
            siblingNodes.map((n) => ({ nodeId: n.nodeId, status: n.status as NodeRunStatus })),
          );
          if (toCancel.length > 0) {
            await tx.nodeRun.updateMany({
              where: { runId: run.id, nodeId: { in: toCancel } },
              data: { status: 'CANCELLED', nextAttemptAt: null, completedAt: now },
            });
          }

          events.push(
            {
              type: 'effect.needs_review',
              payload: {
                effectId: input.effectContext.effectId,
                nodeId: nodeRun.nodeId,
                errorClass: err.errorClass,
                errorCode: err.code,
              },
            },
            {
              type: 'node.needs_review',
              payload: {
                nodeId: nodeRun.nodeId,
                nodeRunId: nodeRun.id,
                errorCode: err.code,
                cancelledNodeIds: toCancel,
              },
            },
          );

          const finalNodes = await tx.nodeRun.findMany({
            where: { runId: run.id },
            select: { status: true },
          });
          const finalStatus = evaluateWorkflowRunFinalStatus({
            currentRunStatus: run.status as WorkflowRunStatus,
            stopReason,
            nodeStatuses: finalNodes.map((n) => n.status),
          });
          if (finalStatus) {
            await tx.workflowRun.update({
              where: { id: run.id },
              data: { status: finalStatus, completedAt: now },
            });
            events.push({
              type: `run.${finalStatus.toLowerCase()}`,
              payload: { reason: stopReason, errorCode: err.code },
            });
          }

          await appendExecutionEvents(tx, input.workspaceId, run.id, events);
          return { status: 'needs_review', nodeId: nodeRun.nodeId, errorCode: err.code };
        }

        if (err.errorClass !== 'LEASE_LOST') {
          await tx.effect.updateMany({
            where: {
              id: input.effectContext.effectId,
              workspaceId: input.workspaceId,
              runId: run.id,
            },
            data: {
              status: 'DEFINITELY_FAILED',
              errorCode: err.code.slice(0, 64),
              errorMessage: sanitizedMsg,
              resolvedAt: now,
            },
          });
        }
      }

      const decision = evaluateRetryDecision({
        errorClass: err.errorClass,
        attemptCount: nodeRun.attemptCount,
        maxAttempts: input.maxAttempts,
        nowMs: now.getTime(),
        retryAfterMs: err.retryAfterMs,
        policy: this.retryPolicy,
        randomFn: this.randomFn,
      });

      if (decision.shouldRetry && run.stopReason === null) {
        await tx.nodeRun.update({
          where: { id: nodeRun.id },
          data: {
            status: 'RETRY_WAIT',
            leaseOwner: null,
            leaseUntil: null,
            nextAttemptAt: decision.nextAttemptAt,
            errorClass: err.errorClass as ExecutionErrorClass,
            errorCode: err.code.slice(0, 64),
            errorMessage: sanitizedMsg,
          },
        });
        events.push({
          type: 'node.retry_scheduled',
          payload: {
            nodeId: nodeRun.nodeId,
            nodeRunId: nodeRun.id,
            attemptNo: input.attemptNo,
            errorClass: err.errorClass,
            errorCode: err.code,
            delayMs: decision.delayMs,
            nextAttemptAt: decision.nextAttemptAt.toISOString(),
          },
        });
        await appendExecutionEvents(tx, input.workspaceId, run.id, events);
        return {
          status: 'retried',
          nodeId: nodeRun.nodeId,
          attemptNo: input.attemptNo,
        };
      }

      // Permanent failure or retry budget exhausted: stop scheduling new dependent work.
      await tx.nodeRun.update({
        where: { id: nodeRun.id },
        data: {
          status: 'FAILED',
          leaseOwner: null,
          leaseUntil: null,
          nextAttemptAt: null,
          errorClass: err.errorClass as ExecutionErrorClass,
          errorCode: err.code.slice(0, 64),
          errorMessage: sanitizedMsg,
          completedAt: now,
        },
      });

      const stopReason = run.stopReason ?? 'NODE_FAILED';
      await tx.workflowRun.update({
        where: { id: run.id },
        data: {
          stopReason,
          errorCode: run.errorCode ?? err.code.slice(0, 64),
          errorMessage: run.errorMessage ?? sanitizedMsg,
        },
      });

      const siblingNodes = await tx.nodeRun.findMany({
        where: { runId: run.id },
        select: { nodeId: true, status: true },
      });
      const toCancel = planFailureStop(
        siblingNodes.map((n) => ({ nodeId: n.nodeId, status: n.status as NodeRunStatus })),
      );
      if (toCancel.length > 0) {
        await tx.nodeRun.updateMany({
          where: { runId: run.id, nodeId: { in: toCancel } },
          data: { status: 'CANCELLED', nextAttemptAt: null, completedAt: now },
        });
      }

      events.push({
        type: 'node.failed',
        payload: {
          nodeId: nodeRun.nodeId,
          nodeRunId: nodeRun.id,
          attemptNo: input.attemptNo,
          errorClass: err.errorClass,
          errorCode: err.code,
          cancelledNodeIds: toCancel,
        },
      });

      const finalNodes = await tx.nodeRun.findMany({
        where: { runId: run.id },
        select: { status: true },
      });
      const finalStatus = evaluateWorkflowRunFinalStatus({
        currentRunStatus: run.status as WorkflowRunStatus,
        stopReason,
        nodeStatuses: finalNodes.map((n) => n.status),
      });
      if (finalStatus) {
        await tx.workflowRun.update({
          where: { id: run.id },
          data: { status: finalStatus, completedAt: now },
        });
        events.push({
          type: `run.${finalStatus.toLowerCase()}`,
          payload: { reason: stopReason, errorCode: err.code },
        });
      }

      await appendExecutionEvents(tx, input.workspaceId, run.id, events);
      return { status: 'failed', nodeId: nodeRun.nodeId, errorCode: err.code };
    });
  }
}
