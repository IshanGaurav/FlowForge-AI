import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  COMPATIBLE_CREDENTIAL_TYPES_BY_NODE,
  CredentialMetadataSchema,
  RUN_INPUT_MAX_BYTES,
  ReconciliationLogEntrySchema,
  WorkflowDefinitionSchema,
  WorkflowLayoutSchema,
  findUnsupportedExecutionNodeTypes,
  hasWorkspacePermission,
  type CreateWorkflowRunRequest,
  type CreateWorkflowRunResponse,
  type CredentialType,
  type EdgeRunSummary,
  type EffectSummary,
  type ExecutionEventItem,
  type ListRunEventsQuery,
  type ListRunEventsResponse,
  type ListWorkflowRunsQuery,
  type ListWorkflowRunsResponse,
  type MembershipRole,
  type NodeAttemptSummary,
  type NodeRunSummary,
  type ReconcileEffectResponse,
  type RerunWorkflowRunRequest,
  type WorkflowRunDetail,
  type WorkflowRunStatus,
  type WorkflowRunSummary,
  type AgentStepSummary,
  type AiProviderName,
} from '@flowforge/contracts';
import {
  CredentialCipher,
  computeLogicalEffectKey,
  createDefaultConnectorRegistry,
  type ResolvedCredential,
} from '@flowforge/connectors';
import {
  Prisma,
  appendExecutionEvents,
  createWorkflowRunInTx,
  getDbNow,
  lockWorkflowRunForUpdate,
} from '@flowforge/database';
import {
  computeWorkflowDigest,
  evaluateWorkflowRunFinalStatus,
  findHumanApprovalNodesTargetingAction,
  initializeRunGraph,
  planCooperativeCancellation,
  validateWorkflowGraph,
} from '@flowforge/engine';
import { getActiveTraceContext } from '@flowforge/telemetry';
import { AuditService } from '../audit/audit.service';
import { ApiConfigService } from '../config/api-config.service';
import { DatabaseService } from '../infrastructure/database/database.service';
import { MetricsService } from '../metrics/metrics.service';

interface RunRowWithRelations {
  id: string;
  workspaceId: string;
  workflowId: string;
  workflowVersionId: string;
  initiatedByUserId: string | null;
  triggerType: 'MANUAL' | 'WEBHOOK' | 'SCHEDULE';
  triggerId: string | null;
  triggerOccurrenceKey: string | null;
  webhookDeliveryId: string | null;
  actorType: string;
  input: Prisma.JsonValue;
  status: WorkflowRunStatus;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  traceId?: string | null;
  parentRunId: string | null;
  stopReason: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  cancelRequestedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  workflow: { name: string };
  workflowVersion: { version: number };
}

function computeDurationMs(start: Date | null, end: Date | null): number | null {
  if (!start || !end) {
    return null;
  }
  return Math.max(0, end.getTime() - start.getTime());
}

function toRunSummary(row: RunRowWithRelations): WorkflowRunSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    workflowId: row.workflowId,
    workflowName: row.workflow.name,
    workflowVersionId: row.workflowVersionId,
    workflowVersionNumber: row.workflowVersion.version,
    initiatedByUserId: row.initiatedByUserId,
    triggerType: row.triggerType,
    triggerId: row.triggerId,
    triggerOccurrenceKey: row.triggerOccurrenceKey,
    webhookDeliveryId: row.webhookDeliveryId,
    actorType: row.actorType,
    status: row.status,
    idempotencyKey: row.idempotencyKey,
    traceId: row.traceId ?? null,
    parentRunId: row.parentRunId,
    stopReason: row.stopReason,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    cancelRequestedAt: row.cancelRequestedAt ? row.cancelRequestedAt.toISOString() : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    durationMs: computeDurationMs(row.startedAt, row.completedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function assertInputBounded(input: Record<string, unknown>): void {
  let serialized: string;
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw new UnprocessableEntityException('Run input must be valid JSON.');
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > RUN_INPUT_MAX_BYTES) {
    throw new UnprocessableEntityException(
      `Run input size (${bytes} bytes) exceeds maximum allowed limit (${RUN_INPUT_MAX_BYTES} bytes).`,
    );
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function toEffectSummary(row: {
  id: string;
  workspaceId: string;
  runId: string;
  nodeRunId: string;
  logicalEffectKey: string;
  connectorKind: string;
  action: string;
  transportMode: string;
  requestDigest: string;
  status: EffectSummary['status'];
  externalRef: string | null;
  sanitizedMeta: Prisma.JsonValue;
  outcome: Prisma.JsonValue | null;
  errorCode: string | null;
  errorMessage: string | null;
  reconciliationCount: number;
  reconciliationLog: Prisma.JsonValue;
  sentAt: Date | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): EffectSummary {
  const logRaw = Array.isArray(row.reconciliationLog) ? row.reconciliationLog : [];
  const parsedLog = logRaw
    .map((entry) => ReconciliationLogEntrySchema.safeParse(entry))
    .filter((r) => r.success)
    .map((r) => r.data);

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    runId: row.runId,
    nodeRunId: row.nodeRunId,
    logicalEffectKey: row.logicalEffectKey,
    connectorKind: row.connectorKind,
    action: row.action,
    transportMode: row.transportMode,
    requestDigest: row.requestDigest,
    status: row.status,
    externalRef: row.externalRef,
    sanitizedMeta:
      row.sanitizedMeta !== null &&
      typeof row.sanitizedMeta === 'object' &&
      !Array.isArray(row.sanitizedMeta)
        ? (row.sanitizedMeta as Record<string, unknown>)
        : {},
    outcome: row.outcome,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    reconciliationCount: row.reconciliationCount,
    reconciliationLog: parsedLog,
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isSideEffectingNode(nodeType: string, config: Record<string, unknown>): boolean {
  if (nodeType === 'githubAction' || nodeType === 'slackNotify') {
    return true;
  }
  if (nodeType === 'httpRequest') {
    const method = typeof config.method === 'string' ? config.method.toUpperCase() : 'GET';
    return method !== 'GET' && method !== 'HEAD';
  }
  return false;
}

@Injectable()
export class RunsService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(MetricsService) private readonly metricsService?: MetricsService,
  ) {}

  /**
   * Transactional RBAC recheck to prevent authorization races if a member is
   * revoked or downgraded between the HTTP guard and the mutation transaction.
   */
  private async assertExecutePermissionInTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    actorUserId: string,
  ): Promise<void> {
    const membership = await tx.membership.findUnique({
      where: {
        workspaceId_userId: { workspaceId, userId: actorUserId },
      },
      select: { role: true },
    });
    if (
      !membership ||
      !hasWorkspacePermission(membership.role as MembershipRole, 'workflows:execute')
    ) {
      throw new ForbiddenException(
        'You no longer have permission to execute workflows in this workspace.',
      );
    }
  }

  private async initializeRunInTx(
    tx: Prisma.TransactionClient,
    params: {
      workspaceId: string;
      workflowId: string;
      workflowVersionId: string;
      actorUserId: string;
      input: Record<string, unknown>;
      idempotencyKey: string | null;
      requestFingerprint: string | null;
      parentRunId: string | null;
      auditAction: string;
    },
  ): Promise<RunRowWithRelations> {
    const version = await tx.workflowVersion.findFirst({
      where: {
        id: params.workflowVersionId,
        workspaceId: params.workspaceId,
        workflowId: params.workflowId,
      },
      select: { id: true, version: true, definition: true },
    });
    if (!version) {
      throw new UnprocessableEntityException(
        'Published workflow version not found for this workflow.',
      );
    }

    const parsedDef = WorkflowDefinitionSchema.safeParse(version.definition);
    if (!parsedDef.success) {
      throw new UnprocessableEntityException('Published workflow version definition is invalid.');
    }

    const validation = validateWorkflowGraph(parsedDef.data);
    if (!validation.valid) {
      throw new UnprocessableEntityException({
        message: 'Published workflow version failed graph validation.',
        details: validation.errors.map((err) => ({
          field: err.nodeId ?? 'graph',
          issue: err.message,
        })),
      });
    }

    const unsupported = findUnsupportedExecutionNodeTypes(parsedDef.data);
    if (unsupported.length > 0) {
      throw new UnprocessableEntityException({
        message: `Workflow contains node types that are not executable in the current runtime: ${unsupported.join(', ')}.`,
        details: unsupported.map((nodeType) => ({
          field: 'nodeType',
          issue: `Unsupported execution node type "${nodeType}".`,
        })),
      });
    }

    // Pre-flight credential, fixture-mode, and live-write approval policy validation.
    for (const node of parsedDef.data.nodes) {
      const cfg = (node.config ?? {}) as Record<string, unknown>;
      const sideEffecting = isSideEffectingNode(node.type, cfg);
      const credRef =
        typeof cfg.credentialRef === 'string' && cfg.credentialRef.trim().length > 0
          ? cfg.credentialRef.trim()
          : null;

      if (credRef) {
        const credential = await tx.credential.findFirst({
          where: { id: credRef, workspaceId: params.workspaceId },
          select: { id: true, type: true, isFixture: true, revokedAt: true },
        });
        if (!credential) {
          throw new UnprocessableEntityException({
            message: `Node "${node.id}" references a credential that does not exist in this workspace.`,
            details: [{ field: 'credentialRef', issue: 'Credential not found in workspace.' }],
          });
        }
        if (credential.revokedAt !== null) {
          throw new UnprocessableEntityException({
            message: `Node "${node.id}" references a revoked credential.`,
            details: [{ field: 'credentialRef', issue: 'Credential has been revoked.' }],
          });
        }
        const allowedTypes = COMPATIBLE_CREDENTIAL_TYPES_BY_NODE[node.type];
        if (allowedTypes && !allowedTypes.includes(credential.type as CredentialType)) {
          throw new UnprocessableEntityException({
            message: `Credential type ${credential.type} is incompatible with node type ${node.type}.`,
            details: [{ field: 'credentialRef', issue: 'Incompatible credential type.' }],
          });
        }
        if (credential.isFixture && !this.config.connectorFixtureModeEnabled) {
          throw new UnprocessableEntityException({
            message: `FIXTURE_MODE_DISABLED: Fixture credential on node "${node.id}" cannot run when fixture mode is disabled.`,
            details: [{ field: 'credentialRef', issue: 'FIXTURE_MODE_DISABLED' }],
          });
        }
        if (sideEffecting && !credential.isFixture) {
          const boundApprovals = findHumanApprovalNodesTargetingAction(parsedDef.data, node.id);
          if (!this.config.connectorLiveWritesEnabled || boundApprovals.length === 0) {
            throw new UnprocessableEntityException({
              message: `LIVE_WRITE_APPROVAL_REQUIRED: Node "${node.id}" (${node.type}) requires both server live-write enablement and an explicit upstream humanApproval node.`,
              details: [{ field: 'nodeType', issue: 'LIVE_WRITE_APPROVAL_REQUIRED' }],
            });
          }
        }
      } else if (sideEffecting && !this.config.connectorLiveWritesEnabled) {
        throw new UnprocessableEntityException({
          message: `LIVE_WRITE_APPROVAL_REQUIRED: Node "${node.id}" (${node.type}) requires a fixture credential or approved live-write policy before executing side effects.`,
          details: [{ field: 'nodeType', issue: 'LIVE_WRITE_APPROVAL_REQUIRED' }],
        });
      }

      if (node.type === 'aiAgent') {
        const provider = (
          typeof cfg.provider === 'string' ? cfg.provider : 'mock'
        ) as AiProviderName;
        if (provider === 'ollama' && !this.config.ollamaEnabled) {
          throw new UnprocessableEntityException({
            message: `AI_PROVIDER_DISABLED_BY_SERVER: Local Ollama provider on node "${node.id}" is disabled (OLLAMA_ENABLED=false).`,
            details: [{ field: 'provider', issue: 'AI_PROVIDER_DISABLED_BY_SERVER' }],
          });
        }
        if (
          (provider === 'gemini' || provider === 'groq') &&
          !this.config.aiHostedProvidersEnabled
        ) {
          throw new UnprocessableEntityException({
            message: `AI_PROVIDER_DISABLED_BY_SERVER: Hosted provider "${provider}" on node "${node.id}" is disabled under zero-cost default policy (AI_HOSTED_PROVIDERS_ENABLED=false).`,
            details: [{ field: 'provider', issue: 'AI_PROVIDER_DISABLED_BY_SERVER' }],
          });
        }
        const wsPolicy = await tx.workspaceAiPolicy.findUnique({
          where: { workspaceId: params.workspaceId },
          select: {
            enabledProviders: true,
            allowHostedProviders: true,
            allowLocalOllama: true,
          },
        });
        const enabledProviders = wsPolicy?.enabledProviders ?? ['mock'];
        if (!enabledProviders.includes(provider)) {
          throw new UnprocessableEntityException({
            message: `AI_PROVIDER_DISABLED_BY_WORKSPACE: Provider "${provider}" on node "${node.id}" is not enabled in workspace AI policy.`,
            details: [{ field: 'provider', issue: 'AI_PROVIDER_DISABLED_BY_WORKSPACE' }],
          });
        }
        if ((provider === 'gemini' || provider === 'groq') && !wsPolicy?.allowHostedProviders) {
          throw new UnprocessableEntityException({
            message: `AI_PROVIDER_DISABLED_BY_WORKSPACE: Hosted provider "${provider}" requires explicit workspace owner opt-in.`,
            details: [{ field: 'provider', issue: 'AI_PROVIDER_DISABLED_BY_WORKSPACE' }],
          });
        }
        if (provider === 'ollama' && !wsPolicy?.allowLocalOllama) {
          throw new UnprocessableEntityException({
            message: `AI_PROVIDER_DISABLED_BY_WORKSPACE: Local Ollama requires explicit workspace owner opt-in.`,
            details: [{ field: 'provider', issue: 'AI_PROVIDER_DISABLED_BY_WORKSPACE' }],
          });
        }
        const fallbackProvider =
          typeof cfg.fallbackProvider === 'string' && cfg.fallbackProvider.trim().length > 0
            ? (cfg.fallbackProvider.trim() as AiProviderName)
            : null;
        if (fallbackProvider) {
          if (provider !== 'mock' && fallbackProvider === 'mock') {
            throw new UnprocessableEntityException({
              message: `POLICY_BLOCKED: Silent fallback from real provider "${provider}" to "mock" is forbidden.`,
              details: [{ field: 'fallbackProvider', issue: 'POLICY_BLOCKED' }],
            });
          }
          if (fallbackProvider === 'ollama' && !this.config.ollamaEnabled) {
            throw new UnprocessableEntityException({
              message: `AI_PROVIDER_DISABLED_BY_SERVER: Fallback provider "ollama" is disabled.`,
              details: [{ field: 'fallbackProvider', issue: 'AI_PROVIDER_DISABLED_BY_SERVER' }],
            });
          }
          if (
            (fallbackProvider === 'gemini' || fallbackProvider === 'groq') &&
            !this.config.aiHostedProvidersEnabled
          ) {
            throw new UnprocessableEntityException({
              message: `AI_PROVIDER_DISABLED_BY_SERVER: Fallback provider "${fallbackProvider}" is disabled.`,
              details: [{ field: 'fallbackProvider', issue: 'AI_PROVIDER_DISABLED_BY_SERVER' }],
            });
          }
          if (!enabledProviders.includes(fallbackProvider)) {
            throw new UnprocessableEntityException({
              message: `AI_PROVIDER_DISABLED_BY_WORKSPACE: Fallback provider "${fallbackProvider}" is not enabled in workspace AI policy.`,
              details: [{ field: 'fallbackProvider', issue: 'AI_PROVIDER_DISABLED_BY_WORKSPACE' }],
            });
          }
        }
      }
    }

    const graphInit = initializeRunGraph(parsedDef.data);
    const { createdRun } = await createWorkflowRunInTx(tx, {
      workspaceId: params.workspaceId,
      workflowId: params.workflowId,
      workflowVersionId: version.id,
      workflowVersionNumber: version.version,
      triggerType: 'MANUAL',
      initiatedByUserId: params.actorUserId,
      actorType: 'USER',
      input: params.input,
      idempotencyKey: params.idempotencyKey,
      requestFingerprint: params.requestFingerprint,
      parentRunId: params.parentRunId,
      triggerNodeId: graphInit.triggerNodeId,
      nodes: graphInit.nodes,
      edges: graphInit.edges,
      traceId: getActiveTraceContext()?.traceId ?? null,
      traceparent: getActiveTraceContext()?.traceparent ?? null,
    });
    this.metricsService?.metrics.workflowRunsStartedTotal
      .labels(params.parentRunId ? 'RERUN' : 'MANUAL')
      .inc();

    await this.auditService.record(tx, {
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      action: params.auditAction,
      resourceType: 'workflow_run',
      resourceId: createdRun.id,
      metadata: {
        workflowId: params.workflowId,
        workflowVersionId: version.id,
        workflowVersionNumber: version.version,
        parentRunId: params.parentRunId,
      },
    });

    return createdRun;
  }

  private async resolveIdempotentReplay(
    workspaceId: string,
    workflowId: string,
    idempotencyKey: string,
    requestFingerprint: string,
  ): Promise<CreateWorkflowRunResponse | null> {
    const existing = await this.database.getClient().workflowRun.findFirst({
      where: {
        workspaceId,
        workflowId,
        idempotencyKey,
      },
      include: {
        workflow: { select: { name: true } },
        workflowVersion: { select: { version: true } },
      },
    });

    if (!existing) {
      return null;
    }

    if (existing.requestFingerprint !== requestFingerprint) {
      throw new ConflictException(
        'Idempotency-Key was already used with a different request payload for this workflow.',
      );
    }

    return {
      run: toRunSummary(existing),
      idempotentReplay: true,
    };
  }

  async createRun(
    workspaceId: string,
    workflowId: string,
    actorUserId: string,
    input: CreateWorkflowRunRequest,
    idempotencyKey: string | null,
  ): Promise<CreateWorkflowRunResponse> {
    assertInputBounded(input.input);

    // Fingerprint intentionally uses the caller's explicitVersionId (or null),
    // NOT the dynamically resolved activeVersionId, so replaying with the same key
    // after a later publish still returns the original run.
    const requestFingerprint = computeWorkflowDigest({
      kind: 'manual_run',
      workflowId,
      explicitWorkflowVersionId: input.workflowVersionId ?? null,
      input: input.input,
    });

    try {
      const created = await this.database.getClient().$transaction(async (tx) => {
        await this.assertExecutePermissionInTx(tx, workspaceId, actorUserId);

        if (idempotencyKey) {
          const existing = await tx.workflowRun.findFirst({
            where: { workspaceId, workflowId, idempotencyKey },
            include: {
              workflow: { select: { name: true } },
              workflowVersion: { select: { version: true } },
            },
          });
          if (existing) {
            if (existing.requestFingerprint !== requestFingerprint) {
              throw new ConflictException(
                'Idempotency-Key was already used with a different request payload for this workflow.',
              );
            }
            return { row: existing, replay: true };
          }
        }

        const workflow = await tx.workflow.findFirst({
          where: { id: workflowId, workspaceId },
          select: { id: true, archivedAt: true, activeVersionId: true },
        });
        if (!workflow) {
          throw new NotFoundException('Workflow not found.');
        }
        if (workflow.archivedAt !== null) {
          throw new ConflictException('Archived workflows cannot be executed.');
        }

        const versionIdToRun = input.workflowVersionId ?? workflow.activeVersionId;
        if (!versionIdToRun) {
          throw new UnprocessableEntityException(
            'Workflow must have a published version before it can be executed.',
          );
        }

        const row = await this.initializeRunInTx(tx, {
          workspaceId,
          workflowId,
          workflowVersionId: versionIdToRun,
          actorUserId,
          input: input.input,
          idempotencyKey,
          requestFingerprint,
          parentRunId: null,
          auditAction: 'workflow_run.created',
        });

        return { row, replay: false };
      });

      return {
        run: toRunSummary(created.row),
        idempotentReplay: created.replay,
      };
    } catch (error) {
      if (idempotencyKey && isUniqueConstraintError(error)) {
        const replay = await this.resolveIdempotentReplay(
          workspaceId,
          workflowId,
          idempotencyKey,
          requestFingerprint,
        );
        if (replay) {
          return replay;
        }
      }
      throw error;
    }
  }

  async rerun(
    workspaceId: string,
    originalRunId: string,
    actorUserId: string,
    body: RerunWorkflowRunRequest,
    idempotencyKey: string | null,
  ): Promise<CreateWorkflowRunResponse> {
    if (body.input !== undefined) {
      assertInputBounded(body.input);
    }

    const originalLookup = await this.database.getClient().workflowRun.findFirst({
      where: { id: originalRunId, workspaceId },
      select: { id: true, workflowId: true, workflowVersionId: true, input: true },
    });
    if (!originalLookup) {
      throw new NotFoundException('Original workflow run not found.');
    }

    const effectiveInput =
      body.input ??
      (originalLookup.input !== null &&
      typeof originalLookup.input === 'object' &&
      !Array.isArray(originalLookup.input)
        ? (originalLookup.input as Record<string, unknown>)
        : {});

    const requestFingerprint = computeWorkflowDigest({
      kind: 'rerun',
      parentRunId: originalLookup.id,
      workflowId: originalLookup.workflowId,
      workflowVersionId: originalLookup.workflowVersionId,
      input: effectiveInput,
    });

    try {
      const result = await this.database.getClient().$transaction(async (tx) => {
        await this.assertExecutePermissionInTx(tx, workspaceId, actorUserId);

        if (idempotencyKey) {
          const existing = await tx.workflowRun.findFirst({
            where: {
              workspaceId,
              workflowId: originalLookup.workflowId,
              idempotencyKey,
            },
            include: {
              workflow: { select: { name: true } },
              workflowVersion: { select: { version: true } },
            },
          });
          if (existing) {
            if (existing.requestFingerprint !== requestFingerprint) {
              throw new ConflictException(
                'Idempotency-Key was already used with a different rerun payload.',
              );
            }
            return { row: existing, replay: true };
          }
        }

        const workflow = await tx.workflow.findFirst({
          where: { id: originalLookup.workflowId, workspaceId },
          select: { id: true, archivedAt: true },
        });
        if (!workflow) {
          throw new NotFoundException('Workflow not found.');
        }
        if (workflow.archivedAt !== null) {
          throw new ConflictException('Archived workflows cannot be rerun.');
        }

        const row = await this.initializeRunInTx(tx, {
          workspaceId,
          workflowId: originalLookup.workflowId,
          workflowVersionId: originalLookup.workflowVersionId,
          actorUserId,
          input: effectiveInput,
          idempotencyKey,
          requestFingerprint,
          parentRunId: originalLookup.id,
          auditAction: 'workflow_run.rerun_created',
        });

        return { row, replay: false };
      });

      return {
        run: toRunSummary(result.row),
        idempotentReplay: result.replay,
      };
    } catch (error) {
      if (idempotencyKey && isUniqueConstraintError(error)) {
        const replay = await this.resolveIdempotentReplay(
          workspaceId,
          originalLookup.workflowId,
          idempotencyKey,
          requestFingerprint,
        );
        if (replay) {
          return replay;
        }
      }
      throw error;
    }
  }

  async cancelRun(
    workspaceId: string,
    runId: string,
    actorUserId: string,
  ): Promise<WorkflowRunSummary> {
    return this.database.getClient().$transaction(async (tx) => {
      await this.assertExecutePermissionInTx(tx, workspaceId, actorUserId);

      const locked = await lockWorkflowRunForUpdate(tx, workspaceId, runId);
      if (!locked) {
        throw new NotFoundException('Workflow run not found.');
      }

      const now = await getDbNow(tx);
      const run = await tx.workflowRun.findUniqueOrThrow({
        where: { id: runId },
        include: {
          workflow: { select: { name: true } },
          workflowVersion: { select: { version: true } },
        },
      });

      // Repeated cancellation requests are safely idempotent.
      if (run.status === 'CANCELLED' || run.status === 'CANCEL_REQUESTED') {
        return toRunSummary(run);
      }

      if (run.status === 'SUCCEEDED' || run.status === 'FAILED' || run.status === 'NEEDS_REVIEW') {
        throw new ConflictException(`Cannot cancel a run that is already ${run.status}.`);
      }

      const nodes = await tx.nodeRun.findMany({
        where: { runId },
        select: { id: true, nodeId: true, status: true },
      });
      const plan = planCooperativeCancellation(nodes);

      if (plan.nodeIdsToCancel.length > 0) {
        await tx.nodeRun.updateMany({
          where: { runId, nodeId: { in: plan.nodeIdsToCancel } },
          data: { status: 'CANCELLED', nextAttemptAt: null, completedAt: now },
        });
      }

      const pendingApprovals = await tx.approval.findMany({
        where: { workspaceId, runId, status: 'PENDING' },
        select: { id: true },
      });
      if (pendingApprovals.length > 0) {
        await tx.approval.updateMany({
          where: { id: { in: pendingApprovals.map((a) => a.id) }, status: 'PENDING' },
          data: { status: 'CANCELLED' },
        });
      }

      const refreshedNodes = await tx.nodeRun.findMany({
        where: { runId },
        select: { status: true },
      });
      const nextStatus =
        evaluateWorkflowRunFinalStatus({
          currentRunStatus: 'CANCEL_REQUESTED',
          stopReason: 'USER_CANCELLED',
          nodeStatuses: refreshedNodes.map((n) => n.status),
        }) ?? 'CANCEL_REQUESTED';

      const updated = await tx.workflowRun.update({
        where: { id: runId },
        data: {
          status: nextStatus,
          stopReason: 'USER_CANCELLED',
          cancelRequestedAt: run.cancelRequestedAt ?? now,
          ...(nextStatus === 'CANCELLED' ? { completedAt: now } : {}),
        },
        include: {
          workflow: { select: { name: true } },
          workflowVersion: { select: { version: true } },
        },
      });

      const events: Array<{ type: string; payload: Record<string, unknown> }> = [
        {
          type: 'run.cancel_requested',
          payload: {
            actorUserId,
            cancelledNodeIds: plan.nodeIdsToCancel,
            hasInFlightRunningNodes: plan.hasInFlightRunningNodes,
          },
        },
      ];
      if (nextStatus === 'CANCELLED') {
        events.push({ type: 'run.cancelled', payload: { reason: 'USER_CANCELLED' } });
      }
      for (const pa of pendingApprovals) {
        events.push({
          type: 'approval.cancelled',
          payload: { approvalId: pa.id, reason: 'USER_CANCELLED' },
        });
        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'approval.cancelled',
          resourceType: 'approval',
          resourceId: pa.id,
          metadata: { runId, reason: 'USER_CANCELLED' },
        });
      }

      await appendExecutionEvents(tx, workspaceId, runId, events);

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'workflow_run.cancel_requested',
        resourceType: 'workflow_run',
        resourceId: runId,
        metadata: {
          resultingStatus: nextStatus,
          cancelledNodeCount: plan.nodeIdsToCancel.length,
        },
      });

      return toRunSummary(updated);
    });
  }

  async listRuns(
    workspaceId: string,
    query: ListWorkflowRunsQuery,
  ): Promise<ListWorkflowRunsResponse> {
    const where: Prisma.WorkflowRunWhereInput = {
      workspaceId,
      ...(query.workflowId ? { workflowId: query.workflowId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.createdAfter || query.createdBefore
        ? {
            createdAt: {
              ...(query.createdAfter ? { gte: new Date(query.createdAfter) } : {}),
              ...(query.createdBefore ? { lte: new Date(query.createdBefore) } : {}),
            },
          }
        : {}),
    };

    const rows = await this.database.getClient().workflowRun.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: {
        workflow: { select: { name: true } },
        workflowVersion: { select: { version: true } },
      },
    });

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const nextCursor = hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null;

    return {
      runs: pageRows.map(toRunSummary),
      pagination: {
        nextCursor,
        hasMore,
        limit: query.limit,
      },
    };
  }

  async getRunDetail(workspaceId: string, runId: string): Promise<WorkflowRunDetail> {
    const row = await this.database.getClient().workflowRun.findFirst({
      where: { id: runId, workspaceId },
      include: {
        workflow: { select: { name: true } },
        workflowVersion: { select: { version: true, definition: true, layout: true } },
        nodeRuns: {
          orderBy: [{ createdAt: 'asc' }, { nodeId: 'asc' }],
          include: {
            attempts: {
              orderBy: { attemptNo: 'asc' },
            },
          },
        },
        edgeRuns: {
          orderBy: [{ fromNodeId: 'asc' }, { toNodeId: 'asc' }, { port: 'asc' }],
        },
        effects: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
        agentSteps: {
          orderBy: [{ nodeRunId: 'asc' }, { stepIndex: 'asc' }],
        },
        approvals: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { decidedBy: { select: { email: true } } },
        },
      },
    });

    if (!row) {
      throw new NotFoundException('Workflow run not found.');
    }

    const nodeRuns: NodeRunSummary[] = row.nodeRuns.map((node) => {
      const attempts: NodeAttemptSummary[] = node.attempts.map((a) => ({
        id: a.id,
        attemptNo: a.attemptNo,
        dispatchGeneration: a.dispatchGeneration,
        fenceToken: a.fenceToken.toString(),
        workerId: a.workerId,
        status: a.status,
        errorClass: a.errorClass,
        errorCode: a.errorCode,
        errorMessage: a.errorMessage,
        startedAt: a.startedAt.toISOString(),
        completedAt: a.completedAt ? a.completedAt.toISOString() : null,
        durationMs: computeDurationMs(a.startedAt, a.completedAt),
      }));

      return {
        id: node.id,
        nodeId: node.nodeId,
        nodeType: node.nodeType,
        status: node.status,
        dispatchGeneration: node.dispatchGeneration,
        attemptCount: node.attemptCount,
        fenceToken: node.fenceToken.toString(),
        leaseOwner: node.leaseOwner,
        leaseUntil: node.leaseUntil ? node.leaseUntil.toISOString() : null,
        nextAttemptAt: node.nextAttemptAt ? node.nextAttemptAt.toISOString() : null,
        output: node.output,
        errorClass: node.errorClass,
        errorCode: node.errorCode,
        errorMessage: node.errorMessage,
        startedAt: node.startedAt ? node.startedAt.toISOString() : null,
        completedAt: node.completedAt ? node.completedAt.toISOString() : null,
        durationMs: computeDurationMs(node.startedAt, node.completedAt),
        attempts,
      };
    });

    const edgeRuns: EdgeRunSummary[] = row.edgeRuns.map((edge) => ({
      id: edge.id,
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      port: edge.port,
      state: edge.state,
      resolvedAt: edge.resolvedAt ? edge.resolvedAt.toISOString() : null,
    }));

    const safeInput =
      row.input !== null && typeof row.input === 'object' && !Array.isArray(row.input)
        ? (row.input as Record<string, unknown>)
        : {};

    const parsedLayout =
      row.workflowVersion.layout !== null && row.workflowVersion.layout !== undefined
        ? WorkflowLayoutSchema.safeParse(row.workflowVersion.layout)
        : null;

    const agentSteps: AgentStepSummary[] = row.agentSteps.map((step) => ({
      id: step.id,
      nodeRunId: step.nodeRunId,
      stepIndex: step.stepIndex,
      kind: step.kind,
      status: step.status,
      provider: step.provider,
      model: step.model,
      isMock: step.isMock,
      toolServer: step.toolServer,
      toolName: step.toolName,
      logicalCallKey: step.logicalCallKey,
      fenceToken: step.fenceToken.toString(),
      sanitizedInput: step.sanitizedInput,
      sanitizedOutput: step.sanitizedOutput,
      promptTokens: step.promptTokens,
      completionTokens: step.completionTokens,
      totalTokens: step.totalTokens,
      durationMs: step.durationMs,
      finishReason: step.finishReason,
      errorCategory: step.errorCategory,
      errorMessage: step.errorMessage,
      startedAt: step.startedAt.toISOString(),
      completedAt: step.completedAt ? step.completedAt.toISOString() : null,
    }));

    return {
      ...toRunSummary(row),
      input: safeInput,
      workflowVersionDefinition: row.workflowVersion.definition,
      workflowVersionLayout: parsedLayout?.success ? parsedLayout.data : null,
      nodeRuns,
      edgeRuns,
      effects: row.effects.map(toEffectSummary),
      agentSteps,
      approvals: row.approvals.map((a) => ({
        id: a.id,
        workspaceId: a.workspaceId,
        runId: a.runId,
        workflowId: a.workflowId,
        workflowVersionId: a.workflowVersionId,
        approvalNodeRunId: a.approvalNodeRunId,
        approvalNodeId: a.approvalNodeId,
        targetActionNodeRunId: a.targetActionNodeRunId,
        targetActionNodeId: a.targetActionNodeId,
        connectorKind: a.connectorKind,
        operation: a.operation,
        destination: a.destination,
        credentialId: a.credentialId,
        credentialVersion: a.credentialVersion,
        credentialKeyVersion: a.credentialKeyVersion,
        transportMode: a.transportMode === 'live' ? 'live' : 'fixture',
        summary: a.summary,
        rejectionBehavior: a.rejectionBehavior === 'skip_target' ? 'skip_target' : 'fail_run',
        sourceProvider: a.sourceProvider,
        sourceModel: a.sourceModel,
        sourceIsMock: a.sourceIsMock,
        normalizedProposal:
          a.normalizedProposal !== null &&
          typeof a.normalizedProposal === 'object' &&
          !Array.isArray(a.normalizedProposal)
            ? (a.normalizedProposal as Record<string, unknown>)
            : {},
        proposalDigest: a.proposalDigest,
        status: a.status,
        expiresAt: a.expiresAt.toISOString(),
        decidedByUserId: a.decidedByUserId,
        decidedByEmail: a.decidedBy?.email ?? null,
        decidedAt: a.decidedAt ? a.decidedAt.toISOString() : null,
        decision: a.decision === 'APPROVE' || a.decision === 'REJECT' ? a.decision : null,
        decisionReason: a.decisionReason,
        invalidatedAt: a.invalidatedAt ? a.invalidatedAt.toISOString() : null,
        invalidationReason: a.invalidationReason,
        consumedAt: a.consumedAt ? a.consumedAt.toISOString() : null,
        consumedEffectKey: a.consumedEffectKey,
        createdAt: a.createdAt.toISOString(),
        updatedAt: a.updatedAt.toISOString(),
      })),
    };
  }

  /**
   * Performs a read-only external effect reconciliation check.
   * NEVER resends a side effect and NEVER silently overwrites terminal `NEEDS_REVIEW` history.
   */
  async reconcileEffectReadOnly(
    workspaceId: string,
    runId: string,
    effectId: string,
    actorUserId: string,
  ): Promise<ReconcileEffectResponse> {
    const db = this.database.getClient();
    const effect = await db.effect.findFirst({
      where: { id: effectId, workspaceId, runId },
      include: {
        run: {
          select: {
            id: true,
            input: true,
            workflowVersion: { select: { definition: true } },
            nodeRuns: { select: { id: true, nodeId: true, output: true } },
          },
        },
        nodeRun: { select: { id: true, nodeId: true, nodeType: true } },
      },
    });

    if (!effect) {
      throw new NotFoundException('External effect not found for this workflow run.');
    }
    if (effect.status !== 'IN_FLIGHT' && effect.status !== 'NEEDS_REVIEW') {
      throw new ConflictException(
        `Effect status "${effect.status}" does not require reconciliation.`,
      );
    }

    const parsedDef = WorkflowDefinitionSchema.safeParse(effect.run.workflowVersion.definition);
    const node = parsedDef.success
      ? parsedDef.data.nodes.find((n) => n.id === effect.nodeRun.nodeId)
      : undefined;

    const registry = createDefaultConnectorRegistry();
    const connector = node
      ? registry.get(node.type as Parameters<typeof registry.get>[0])
      : undefined;

    let reconciliationStatus: 'confirmed' | 'not_found' | 'uncertain' = 'uncertain';
    let externalRef: string | undefined;
    let outcome: Record<string, unknown> | undefined;
    let note = 'Read-only provider lookup is unavailable for this connector or fixture state.';

    if (connector?.reconcile && node) {
      const cfg = (node.config ?? {}) as Record<string, unknown>;
      let credential: ResolvedCredential | undefined;
      const credRef =
        typeof cfg.credentialRef === 'string' && cfg.credentialRef.trim().length > 0
          ? cfg.credentialRef.trim()
          : null;

      if (credRef) {
        const credRow = await db.credential.findFirst({
          where: { id: credRef, workspaceId, revokedAt: null },
        });
        if (credRow) {
          try {
            const cipher = CredentialCipher.fromEnv(
              this.config.credentialEncryptionKeyVersion,
              this.config.credentialEncryptionKeys,
            );
            const secret = cipher.decryptSecret(
              {
                ciphertext: Buffer.from(credRow.ciphertext),
                nonce: Buffer.from(credRow.nonce),
                authTag: Buffer.from(credRow.authTag),
                keyVersion: credRow.keyVersion,
              },
              { workspaceId, credentialId: credRow.id, type: credRow.type },
            );
            const metaParsed = CredentialMetadataSchema.safeParse(credRow.metadata ?? {});
            credential = {
              id: credRow.id,
              workspaceId,
              type: credRow.type,
              label: credRow.label,
              isFixture: credRow.isFixture,
              metadata: metaParsed.success ? metaParsed.data : {},
              secret,
            };
          } catch {
            note = 'Unable to decrypt credential for read-only reconciliation check.';
          }
        }
      }

      if (effect.transportMode === 'live' && (!credRef || credential)) {
        const allOutputs: Record<string, Record<string, unknown>> = {};
        for (const nr of effect.run.nodeRuns) {
          if (nr.output !== null && typeof nr.output === 'object' && !Array.isArray(nr.output)) {
            allOutputs[nr.nodeId] = nr.output as Record<string, unknown>;
          }
        }
        const safeInput =
          effect.run.input !== null &&
          typeof effect.run.input === 'object' &&
          !Array.isArray(effect.run.input)
            ? (effect.run.input as Record<string, unknown>)
            : {};

        try {
          const result = await connector.reconcile(cfg, {
            workspaceId,
            runId,
            nodeId: node.id,
            logicalEffectKey:
              effect.logicalEffectKey ||
              computeLogicalEffectKey({
                runId,
                nodeRunId: effect.nodeRunId,
                action: effect.action,
              }),
            credential,
            transportMode: 'live',
            policy: {
              fixtureModeEnabled: this.config.connectorFixtureModeEnabled,
              allowLiveWrites: false,
              httpAllowedHosts: this.config.httpConnectorAllowedHosts,
              httpAllowedPorts: this.config.httpConnectorAllowedPorts,
              requestTimeoutMs: 5000,
            },
            signal: AbortSignal.timeout(5000),
            refContext: { input: safeInput, prev: {}, nodes: allOutputs },
          });
          reconciliationStatus = result.status;
          externalRef = result.externalRef;
          outcome = result.output;
          note = result.note.slice(0, 240);
        } catch (err) {
          note =
            err instanceof Error
              ? err.message.slice(0, 240)
              : 'Read-only reconciliation probe failed.';
        }
      } else if (effect.transportMode === 'fixture') {
        note =
          'Effect executed in isolated fixture mode; manual API read-only check verified durable ledger state without contacting any external provider.';
      }
    }

    const updated = await db.$transaction(async (tx) => {
      await this.assertExecutePermissionInTx(tx, workspaceId, actorUserId);

      const locked = await lockWorkflowRunForUpdate(tx, workspaceId, runId);
      if (!locked) {
        throw new NotFoundException('Workflow run not found.');
      }

      const now = await getDbNow(tx);
      const current = await tx.effect.findFirst({
        where: { id: effectId, workspaceId, runId },
      });
      if (!current) {
        throw new NotFoundException('External effect not found.');
      }

      const existingLog = Array.isArray(current.reconciliationLog)
        ? [...current.reconciliationLog]
        : [];
      existingLog.push({
        at: now.toISOString(),
        source: 'manual_api',
        status: reconciliationStatus,
        externalRef: externalRef ?? null,
        note,
      });

      const confirmInFlight =
        current.status === 'IN_FLIGHT' && reconciliationStatus === 'confirmed';

      const saved = await tx.effect.update({
        where: { id: current.id },
        data: {
          reconciliationCount: { increment: 1 },
          reconciliationLog: existingLog as Prisma.InputJsonValue,
          ...(confirmInFlight
            ? {
                status: 'CONFIRMED',
                externalRef: externalRef ?? current.externalRef,
                ...(outcome ? { outcome: outcome as Prisma.InputJsonValue } : {}),
                resolvedAt: now,
              }
            : {}),
        },
      });

      await appendExecutionEvents(tx, workspaceId, runId, [
        {
          type: 'effect.reconciled',
          payload: {
            effectId: current.id,
            logicalEffectKey: current.logicalEffectKey,
            reconciliationStatus,
            source: 'manual_api',
            note,
          },
        },
      ]);

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'effect.reconciled',
        resourceType: 'effect',
        resourceId: current.id,
        metadata: {
          runId,
          logicalEffectKey: current.logicalEffectKey,
          reconciliationStatus,
          transportMode: current.transportMode,
        },
      });

      return saved;
    });

    return {
      effect: toEffectSummary(updated),
      reconciliationStatus,
      note,
    };
  }

  async listRunEvents(
    workspaceId: string,
    runId: string,
    query: ListRunEventsQuery,
  ): Promise<ListRunEventsResponse> {
    const runExists = await this.database.getClient().workflowRun.findFirst({
      where: { id: runId, workspaceId },
      select: { id: true },
    });
    if (!runExists) {
      throw new NotFoundException('Workflow run not found.');
    }

    const rows = await this.database.getClient().executionEvent.findMany({
      where: {
        workspaceId,
        runId,
        seq: { gt: query.afterSeq },
      },
      orderBy: { seq: 'asc' },
      take: query.limit + 1,
    });

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const events: ExecutionEventItem[] = pageRows.map((evt) => ({
      id: evt.id,
      seq: evt.seq,
      type: evt.type,
      payload:
        evt.payload !== null && typeof evt.payload === 'object' && !Array.isArray(evt.payload)
          ? (evt.payload as Record<string, unknown>)
          : {},
      createdAt: evt.createdAt.toISOString(),
    }));

    const nextAfterSeq = events.length > 0 ? events[events.length - 1]!.seq : query.afterSeq;

    return {
      events,
      nextAfterSeq,
      hasMore,
    };
  }
}
