import type { EdgeRunState, NodeRunStatus, Prisma, TriggerKind } from './generated/prisma/client';
import { appendExecutionEvents, getDbNow } from './execution-helpers';

export interface InitialNodeRunSpec {
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: NodeRunStatus;
  readonly dispatchGeneration: number;
}

export interface InitialEdgeRunSpec {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly port: string;
  readonly state: EdgeRunState;
}

export interface CreateWorkflowRunInTxParams {
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly workflowVersionNumber: number;
  readonly triggerType: TriggerKind;
  readonly triggerId?: string | null;
  readonly triggerOccurrenceKey?: string | null;
  readonly webhookDeliveryId?: string | null;
  readonly initiatedByUserId?: string | null;
  readonly actorType: 'USER' | 'SYSTEM_WEBHOOK' | 'SYSTEM_SCHEDULE';
  readonly input: Record<string, unknown>;
  readonly idempotencyKey?: string | null;
  readonly requestFingerprint?: string | null;
  readonly parentRunId?: string | null;
  readonly triggerNodeId: string;
  readonly nodes: readonly InitialNodeRunSpec[];
  readonly edges: readonly InitialEdgeRunSpec[];
  readonly traceId?: string | null;
  readonly traceparent?: string | null;
  readonly eventExtra?: Record<string, unknown>;
}

/**
 * Shared atomic PostgreSQL run initializer used identically by:
 * - Manual runs & reruns (`apps/api/src/runs/runs.service.ts`)
 * - Signed GitHub webhooks (`apps/api/src/triggers/webhooks.service.ts`)
 * - Durable scheduled triggers (`apps/scheduler/src/services/schedule-trigger.service.ts`)
 *
 * Guarantees run, node_runs, edge_runs, root outbox row, and initial execution events
 * commit in ONE transaction without depending on queue availability.
 */
export async function createWorkflowRunInTx(
  tx: Prisma.TransactionClient,
  params: CreateWorkflowRunInTxParams,
) {
  const now = await getDbNow(tx);

  const createdRun = await tx.workflowRun.create({
    data: {
      workspaceId: params.workspaceId,
      workflowId: params.workflowId,
      workflowVersionId: params.workflowVersionId,
      initiatedByUserId: params.initiatedByUserId ?? null,
      triggerType: params.triggerType,
      triggerId: params.triggerId ?? null,
      triggerOccurrenceKey: params.triggerOccurrenceKey ?? null,
      webhookDeliveryId: params.webhookDeliveryId ?? null,
      actorType: params.actorType,
      input: params.input as Prisma.InputJsonValue,
      status: 'QUEUED',
      idempotencyKey: params.idempotencyKey ?? null,
      requestFingerprint: params.requestFingerprint ?? null,
      parentRunId: params.parentRunId ?? null,
      traceId: params.traceId ?? null,
      traceparent: params.traceparent ?? null,
    },
    include: {
      workflow: { select: { name: true } },
      workflowVersion: { select: { version: true } },
    },
  });

  await tx.nodeRun.createMany({
    data: params.nodes.map((node) => ({
      workspaceId: params.workspaceId,
      runId: createdRun.id,
      nodeId: node.nodeId,
      nodeType: node.nodeType,
      status: node.status,
      dispatchGeneration: node.dispatchGeneration,
    })),
  });

  if (params.edges.length > 0) {
    await tx.edgeRun.createMany({
      data: params.edges.map((edge) => ({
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
      runId_nodeId: { runId: createdRun.id, nodeId: params.triggerNodeId },
    },
    select: { id: true, nodeId: true, dispatchGeneration: true },
  });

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
        workflowVersionId: params.workflowVersionId,
        workflowVersionNumber: params.workflowVersionNumber,
        parentRunId: params.parentRunId ?? null,
        triggerType: params.triggerType,
        triggerId: params.triggerId ?? null,
        triggerOccurrenceKey: params.triggerOccurrenceKey ?? null,
        webhookDeliveryId: params.webhookDeliveryId ?? null,
        actorType: params.actorType,
        ...(params.eventExtra ?? {}),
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

  return { createdRun, now };
}
