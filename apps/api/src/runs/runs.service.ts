import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  RUN_INPUT_MAX_BYTES,
  WorkflowDefinitionSchema,
  WorkflowLayoutSchema,
  findUnsupportedExecutionNodeTypes,
  hasWorkspacePermission,
  type CreateWorkflowRunRequest,
  type CreateWorkflowRunResponse,
  type EdgeRunSummary,
  type ExecutionEventItem,
  type ListRunEventsQuery,
  type ListRunEventsResponse,
  type ListWorkflowRunsQuery,
  type ListWorkflowRunsResponse,
  type MembershipRole,
  type NodeAttemptSummary,
  type NodeRunSummary,
  type RerunWorkflowRunRequest,
  type WorkflowRunDetail,
  type WorkflowRunStatus,
  type WorkflowRunSummary,
} from '@flowforge/contracts';
import {
  Prisma,
  appendExecutionEvents,
  getDbNow,
  lockWorkflowRunForUpdate,
} from '@flowforge/database';
import {
  computeWorkflowDigest,
  evaluateWorkflowRunFinalStatus,
  initializeRunGraph,
  planCooperativeCancellation,
  validateWorkflowGraph,
} from '@flowforge/engine';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../infrastructure/database/database.service';

interface RunRowWithRelations {
  id: string;
  workspaceId: string;
  workflowId: string;
  workflowVersionId: string;
  initiatedByUserId: string | null;
  triggerType: 'MANUAL' | 'WEBHOOK' | 'SCHEDULE';
  input: Prisma.JsonValue;
  status: WorkflowRunStatus;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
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
    status: row.status,
    idempotencyKey: row.idempotencyKey,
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

@Injectable()
export class RunsService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly auditService: AuditService,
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
        message: `Workflow contains node types that are not executable in Phase 4: ${unsupported.join(', ')}.`,
        details: unsupported.map((nodeType) => ({
          field: 'nodeType',
          issue: `Unsupported execution node type "${nodeType}".`,
        })),
      });
    }

    const graphInit = initializeRunGraph(parsedDef.data);
    const now = await getDbNow(tx);

    const createdRun = await tx.workflowRun.create({
      data: {
        workspaceId: params.workspaceId,
        workflowId: params.workflowId,
        workflowVersionId: version.id,
        initiatedByUserId: params.actorUserId,
        triggerType: 'MANUAL',
        input: params.input as Prisma.InputJsonValue,
        status: 'QUEUED',
        idempotencyKey: params.idempotencyKey,
        requestFingerprint: params.requestFingerprint,
        parentRunId: params.parentRunId,
      },
      include: {
        workflow: { select: { name: true } },
        workflowVersion: { select: { version: true } },
      },
    });

    await tx.nodeRun.createMany({
      data: graphInit.nodes.map((node) => ({
        workspaceId: params.workspaceId,
        runId: createdRun.id,
        nodeId: node.nodeId,
        nodeType: node.nodeType,
        status: node.status,
        dispatchGeneration: node.dispatchGeneration,
      })),
    });

    if (graphInit.edges.length > 0) {
      await tx.edgeRun.createMany({
        data: graphInit.edges.map((edge) => ({
          workspaceId: params.workspaceId,
          runId: createdRun.id,
          fromNodeId: edge.fromNodeId,
          toNodeId: edge.toNodeId,
          port: edge.port,
          state: edge.state,
        })),
      });
    }

    const triggerNodeRun = await tx.nodeRun.findUniqueOrThrow({
      where: {
        runId_nodeId: { runId: createdRun.id, nodeId: graphInit.triggerNodeId },
      },
      select: { id: true, nodeId: true, dispatchGeneration: true },
    });

    // Transactional outbox record written atomically with run creation.
    // Queue availability is NOT required to accept and persist a run.
    await tx.outbox.create({
      data: {
        workspaceId: params.workspaceId,
        runId: createdRun.id,
        nodeRunId: triggerNodeRun.id,
        kind: 'DISPATCH_NODE',
        dispatchGeneration: triggerNodeRun.dispatchGeneration,
        status: 'PENDING',
        availableAt: now,
      },
    });

    await appendExecutionEvents(tx, params.workspaceId, createdRun.id, [
      {
        type: 'run.created',
        payload: {
          workflowId: params.workflowId,
          workflowVersionId: version.id,
          workflowVersionNumber: version.version,
          parentRunId: params.parentRunId,
          triggerType: 'MANUAL',
        },
      },
      {
        type: 'node.ready',
        payload: {
          nodeId: triggerNodeRun.nodeId,
          nodeRunId: triggerNodeRun.id,
          dispatchGeneration: triggerNodeRun.dispatchGeneration,
          reason: 'initial_trigger',
        },
      },
    ]);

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

    return {
      ...toRunSummary(row),
      input: safeInput,
      workflowVersionDefinition: row.workflowVersion.definition,
      workflowVersionLayout: parsedLayout?.success ? parsedLayout.data : null,
      nodeRuns,
      edgeRuns,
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
