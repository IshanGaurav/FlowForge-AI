import { timingSafeEqual } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ReconciliationLogEntrySchema,
  hasWorkspacePermission,
  type ApprovalDetail,
  type ApprovalSummary,
  type DecideApprovalRequest,
  type DecideApprovalResponse,
  type EdgeRunState,
  type EffectSummary,
  type ListApprovalsQuery,
  type ListApprovalsResponse,
  type MembershipRole,
  type NodeRunStatus,
  type WorkflowDefinition,
  type WorkflowRunStatus,
} from '@flowforge/contracts';
import {
  Prisma,
  appendExecutionEvents,
  getDbNow,
  lockWorkflowRunForUpdate,
} from '@flowforge/database';
import {
  buildApprovalTargetMap,
  evaluateWorkflowRunFinalStatus,
  evaluateWorkflowRunNonTerminalStatus,
  planFailureStop,
  resolveAfterApprovalSkipped,
  resolveAfterNodeSuccess,
} from '@flowforge/engine';
import { withSpan } from '@flowforge/telemetry';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../infrastructure/database/database.service';
import { MetricsService } from '../metrics/metrics.service';

interface ApprovalRowWithRelations {
  id: string;
  workspaceId: string;
  runId: string;
  workflowId: string;
  workflowVersionId: string;
  approvalNodeRunId: string;
  approvalNodeId: string;
  targetActionNodeRunId: string;
  targetActionNodeId: string;
  connectorKind: string;
  operation: string;
  destination: string;
  credentialId: string | null;
  credentialVersion: number | null;
  credentialKeyVersion: string | null;
  transportMode: string;
  summary: string;
  rejectionBehavior: string;
  sourceProvider: string | null;
  sourceModel: string | null;
  sourceIsMock: boolean;
  normalizedProposal: Prisma.JsonValue;
  proposalDigest: string;
  status: ApprovalSummary['status'];
  expiresAt: Date;
  decidedByUserId: string | null;
  decidedAt: Date | null;
  decision: string | null;
  decisionReason: string | null;
  invalidatedAt: Date | null;
  invalidationReason: string | null;
  consumedAt: Date | null;
  consumedEffectKey: string | null;
  createdAt: Date;
  updatedAt: Date;
  workflowVersion?: { version: number; workflow?: { name: string } };
  decidedBy?: { email: string } | null;
}

function toApprovalSummary(row: ApprovalRowWithRelations): ApprovalSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    runId: row.runId,
    workflowId: row.workflowId,
    workflowName: row.workflowVersion?.workflow?.name,
    workflowVersionId: row.workflowVersionId,
    workflowVersionNumber: row.workflowVersion?.version,
    approvalNodeRunId: row.approvalNodeRunId,
    approvalNodeId: row.approvalNodeId,
    targetActionNodeRunId: row.targetActionNodeRunId,
    targetActionNodeId: row.targetActionNodeId,
    connectorKind: row.connectorKind,
    operation: row.operation,
    destination: row.destination,
    credentialId: row.credentialId,
    credentialVersion: row.credentialVersion,
    credentialKeyVersion: row.credentialKeyVersion,
    transportMode: row.transportMode === 'live' ? 'live' : 'fixture',
    summary: row.summary,
    rejectionBehavior: row.rejectionBehavior === 'skip_target' ? 'skip_target' : 'fail_run',
    sourceProvider: row.sourceProvider,
    sourceModel: row.sourceModel,
    sourceIsMock: row.sourceIsMock,
    normalizedProposal:
      row.normalizedProposal !== null &&
      typeof row.normalizedProposal === 'object' &&
      !Array.isArray(row.normalizedProposal)
        ? (row.normalizedProposal as Record<string, unknown>)
        : {},
    proposalDigest: row.proposalDigest,
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
    decidedByUserId: row.decidedByUserId,
    decidedByEmail: row.decidedBy?.email ?? null,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    decision: row.decision === 'APPROVE' || row.decision === 'REJECT' ? row.decision : null,
    decisionReason: row.decisionReason,
    invalidatedAt: row.invalidatedAt ? row.invalidatedAt.toISOString() : null,
    invalidationReason: row.invalidationReason,
    consumedAt: row.consumedAt ? row.consumedAt.toISOString() : null,
    consumedEffectKey: row.consumedEffectKey,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

@Injectable()
export class ApprovalsService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Optional() @Inject(MetricsService) private readonly metricsService?: MetricsService,
  ) {}

  async listApprovals(
    workspaceId: string,
    query: ListApprovalsQuery,
  ): Promise<ListApprovalsResponse> {
    const where: Prisma.ApprovalWhereInput = {
      workspaceId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.runId ? { runId: query.runId } : {}),
    };

    const rows = await this.database.getClient().approval.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: {
        workflowVersion: {
          select: { version: true, workflow: { select: { name: true } } },
        },
        decidedBy: { select: { email: true } },
      },
    });

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const nextCursor = hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null;

    return {
      approvals: pageRows.map(toApprovalSummary),
      pagination: { nextCursor, hasMore, limit: query.limit },
    };
  }

  async getApprovalDetail(workspaceId: string, approvalId: string): Promise<ApprovalDetail> {
    const db = this.database.getClient();
    const row = await db.approval.findFirst({
      where: { id: approvalId, workspaceId },
      include: {
        workflowVersion: {
          select: { version: true, workflow: { select: { name: true } } },
        },
        decidedBy: { select: { email: true } },
        effects: {
          orderBy: [{ createdAt: 'asc' }],
        },
      },
    });

    if (!row) {
      throw new NotFoundException('Approval not found.');
    }

    const linkedEffects: EffectSummary[] = row.effects.map((eff) => {
      const logRaw = Array.isArray(eff.reconciliationLog) ? eff.reconciliationLog : [];
      const parsedLog = logRaw
        .map((entry) => ReconciliationLogEntrySchema.safeParse(entry))
        .filter((r) => r.success)
        .map((r) => r.data);
      return {
        id: eff.id,
        workspaceId: eff.workspaceId,
        runId: eff.runId,
        nodeRunId: eff.nodeRunId,
        logicalEffectKey: eff.logicalEffectKey,
        connectorKind: eff.connectorKind,
        action: eff.action,
        transportMode: eff.transportMode,
        requestDigest: eff.requestDigest,
        status: eff.status,
        externalRef: eff.externalRef,
        sanitizedMeta:
          eff.sanitizedMeta !== null &&
          typeof eff.sanitizedMeta === 'object' &&
          !Array.isArray(eff.sanitizedMeta)
            ? (eff.sanitizedMeta as Record<string, unknown>)
            : {},
        outcome: eff.outcome,
        errorCode: eff.errorCode,
        errorMessage: eff.errorMessage,
        reconciliationCount: eff.reconciliationCount,
        reconciliationLog: parsedLog,
        sentAt: eff.sentAt ? eff.sentAt.toISOString() : null,
        resolvedAt: eff.resolvedAt ? eff.resolvedAt.toISOString() : null,
        createdAt: eff.createdAt.toISOString(),
        updatedAt: eff.updatedAt.toISOString(),
      };
    });

    return {
      ...toApprovalSummary(row),
      linkedEffects,
    };
  }

  /**
   * Atomically decides a pending exact-action approval.
   *
   * Lock ordering (deadlock-free with WorkspacesService & Worker):
   *   1. `SELECT id FROM workspaces WHERE id = $wid FOR SHARE` (blocks concurrent role revocation)
   *   2. Re-verify reviewer membership & `approvals:decide` permission
   *   3. `lockWorkflowRunForUpdate(tx, workspaceId, runId)`
   */
  async decideApproval(
    workspaceId: string,
    approvalId: string,
    actorUserId: string,
    input: DecideApprovalRequest,
  ): Promise<DecideApprovalResponse> {
    const db = this.database.getClient();

    const preLookup = await db.approval.findFirst({
      where: { id: approvalId, workspaceId },
      select: { id: true, runId: true },
    });
    if (!preLookup) {
      throw new NotFoundException('Approval not found.');
    }

    const txOutcome = await db.$transaction(async (tx) => {
      // Level 1: Lock workspace FOR SHARE so concurrent role mutations serialize cleanly.
      await tx.$queryRaw`SELECT id FROM "workspaces" WHERE id = ${workspaceId}::uuid FOR SHARE`;

      const membership = await tx.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: actorUserId } },
        select: { role: true },
      });

      if (
        !membership ||
        !hasWorkspacePermission(membership.role as MembershipRole, 'approvals:decide')
      ) {
        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'approval.unauthorized_attempt',
          resourceType: 'approval',
          resourceId: approvalId,
          metadata: {
            runId: preLookup.runId,
            attemptedDecision: input.decision,
            role: membership?.role ?? 'NONE',
          },
        });
        return {
          kind: 'forbidden' as const,
          message: 'You do not have permission to decide approvals in this workspace.',
        };
      }

      // Level 2: Canonical run lock.
      const locked = await lockWorkflowRunForUpdate(tx, workspaceId, preLookup.runId);
      if (!locked) {
        return { kind: 'not_found' as const };
      }

      const now = await getDbNow(tx);
      const approval = await tx.approval.findFirst({
        where: { id: approvalId, workspaceId, runId: preLookup.runId },
      });
      if (!approval) {
        return { kind: 'not_found' as const };
      }

      const run = await tx.workflowRun.findUnique({
        where: { id: approval.runId },
        select: {
          id: true,
          status: true,
          stopReason: true,
          errorCode: true,
          errorMessage: true,
          workflowVersion: { select: { definition: true } },
        },
      });
      const approvalTargetMap = buildApprovalTargetMap(
        run?.workflowVersion?.definition as unknown as WorkflowDefinition | undefined,
      );
      const approvalNode = await tx.nodeRun.findUnique({
        where: { id: approval.approvalNodeRunId },
      });

      if (!run || !approvalNode) {
        return { kind: 'not_found' as const };
      }

      if (approval.status !== 'PENDING') {
        return {
          kind: 'conflict' as const,
          message: `Approval is already ${approval.status} and cannot be decided again.`,
        };
      }

      if (!constantTimeHexEqual(input.expectedProposalDigest, approval.proposalDigest)) {
        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'effect.authorization_denied',
          resourceType: 'approval',
          resourceId: approval.id,
          metadata: {
            runId: run.id,
            errorCode: 'PROPOSAL_DIGEST_MISMATCH',
            reason: 'Reviewer submitted a stale or mismatched proposal digest.',
          },
        });
        return {
          kind: 'conflict' as const,
          message: 'Proposal digest mismatch. Refresh the approval before deciding.',
        };
      }

      // Authoritative DB-time expiry check (commits EXPIRED rather than rolling back).
      if (approval.expiresAt.getTime() <= now.getTime()) {
        await tx.approval.update({
          where: { id: approval.id },
          data: { status: 'EXPIRED' },
        });
        await tx.nodeRun.updateMany({
          where: { id: approval.approvalNodeRunId, status: 'WAITING_APPROVAL' },
          data: {
            status: 'FAILED',
            errorClass: 'TIMEOUT',
            errorCode: 'APPROVAL_EXPIRED',
            errorMessage: 'Approval window expired before a reviewer decided.',
            completedAt: now,
          },
        });

        const stopReason = run.stopReason ?? 'APPROVAL_EXPIRED';
        const events: Array<{ type: string; payload: Record<string, unknown> }> = [
          {
            type: 'approval.expired',
            payload: {
              approvalId: approval.id,
              nodeId: approval.approvalNodeId,
              targetActionNodeId: approval.targetActionNodeId,
            },
          },
        ];

        const runTerminal =
          run.status === 'SUCCEEDED' ||
          run.status === 'FAILED' ||
          run.status === 'CANCELLED' ||
          run.status === 'NEEDS_REVIEW';
        if (!runTerminal) {
          await tx.workflowRun.update({
            where: { id: run.id },
            data: {
              stopReason,
              errorCode: run.errorCode ?? 'APPROVAL_EXPIRED',
              errorMessage:
                run.errorMessage ??
                `Approval "${approval.approvalNodeId}" expired before decision.`,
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
              payload: { reason: stopReason, errorCode: 'APPROVAL_EXPIRED' },
            });
          }
        }

        await appendExecutionEvents(tx, workspaceId, run.id, events);
        await this.auditService.record(tx, {
          workspaceId,
          actorUserId: null,
          action: 'approval.expired',
          resourceType: 'approval',
          resourceId: approval.id,
          metadata: { runId: run.id, proposalDigest: approval.proposalDigest },
        });
        return {
          kind: 'conflict' as const,
          message: 'Approval has expired and can no longer be decided.',
        };
      }

      if (
        run.status === 'CANCEL_REQUESTED' ||
        run.status === 'CANCELLED' ||
        run.status === 'FAILED' ||
        run.status === 'SUCCEEDED' ||
        run.status === 'NEEDS_REVIEW' ||
        run.stopReason !== null ||
        approvalNode.status !== 'WAITING_APPROVAL'
      ) {
        return {
          kind: 'conflict' as const,
          message: `Cannot decide approval while workflow run is ${run.status} and node is ${approvalNode.status}.`,
        };
      }

      // On APPROVE, re-verify bound credential hasn't been revoked/rotated/modified.
      if (input.decision === 'APPROVE' && approval.credentialId) {
        const freshCred = await tx.credential.findFirst({
          where: { id: approval.credentialId, workspaceId },
          select: {
            id: true,
            revokedAt: true,
            secretVersion: true,
            keyVersion: true,
            isFixture: true,
          },
        });
        if (
          !freshCred ||
          freshCred.revokedAt !== null ||
          freshCred.secretVersion !== approval.credentialVersion ||
          freshCred.keyVersion !== approval.credentialKeyVersion ||
          (freshCred.isFixture ? 'fixture' : 'live') !== approval.transportMode
        ) {
          const reason = 'Bound credential was revoked, rotated, or changed before approval.';
          await tx.approval.update({
            where: { id: approval.id },
            data: {
              status: 'INVALIDATED',
              invalidatedAt: now,
              invalidationReason: reason,
            },
          });
          await tx.nodeRun.update({
            where: { id: approvalNode.id },
            data: {
              status: 'FAILED',
              errorClass: 'PERMANENT',
              errorCode: 'APPROVAL_INVALIDATED_CREDENTIAL_CHANGED',
              errorMessage: reason,
              completedAt: now,
            },
          });
          const stopReason = 'NODE_FAILED';
          await tx.workflowRun.update({
            where: { id: run.id },
            data: {
              stopReason,
              errorCode: 'APPROVAL_INVALIDATED_CREDENTIAL_CHANGED',
              errorMessage: reason,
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
          const finalNodes = await tx.nodeRun.findMany({
            where: { runId: run.id },
            select: { status: true },
          });
          const finalStatus = evaluateWorkflowRunFinalStatus({
            currentRunStatus: run.status as WorkflowRunStatus,
            stopReason,
            nodeStatuses: finalNodes.map((n) => n.status),
          });
          const invEvents: Array<{ type: string; payload: Record<string, unknown> }> = [
            {
              type: 'approval.invalidated',
              payload: { approvalId: approval.id, nodeId: approval.approvalNodeId, reason },
            },
          ];
          if (finalStatus) {
            await tx.workflowRun.update({
              where: { id: run.id },
              data: { status: finalStatus, completedAt: now },
            });
            invEvents.push({
              type: `run.${finalStatus.toLowerCase()}`,
              payload: { reason: stopReason },
            });
          }
          await appendExecutionEvents(tx, workspaceId, run.id, invEvents);
          await this.auditService.record(tx, {
            workspaceId,
            actorUserId,
            action: 'approval.invalidated',
            resourceType: 'approval',
            resourceId: approval.id,
            metadata: { runId: run.id, reason },
          });
          return { kind: 'conflict' as const, message: reason };
        }
      }

      const reason = input.reason && input.reason.length > 0 ? input.reason : null;

      if (input.decision === 'APPROVE') {
        const updatedApproval = await tx.approval.update({
          where: { id: approval.id },
          data: {
            status: 'APPROVED',
            decision: 'APPROVE',
            decisionReason: reason,
            decidedByUserId: actorUserId,
            decidedAt: now,
          },
          include: {
            workflowVersion: { select: { version: true, workflow: { select: { name: true } } } },
            decidedBy: { select: { email: true } },
          },
        });

        await tx.nodeRun.update({
          where: { id: approvalNode.id },
          data: {
            status: 'SUCCEEDED',
            completedAt: now,
            output: {
              approvalId: approval.id,
              status: 'APPROVED',
              decision: 'APPROVE',
              decidedByUserId: actorUserId,
              decidedAt: now.toISOString(),
              proposalDigest: approval.proposalDigest,
              targetActionNodeId: approval.targetActionNodeId,
              decisionReason: reason,
            } as Prisma.InputJsonValue,
          },
        });

        const [allNodes, allEdges] = await Promise.all([
          tx.nodeRun.findMany({
            where: { runId: run.id },
            select: { id: true, nodeId: true, status: true, dispatchGeneration: true },
          }),
          tx.edgeRun.findMany({
            where: { runId: run.id },
            select: { fromNodeId: true, toNodeId: true, port: true, state: true },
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
          completedNodeId: approval.approvalNodeId,
          activePorts: ['default'],
          runStopActive: false,
          approvalTargetByApprovalNode: approvalTargetMap,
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

        const events: Array<{ type: string; payload: Record<string, unknown> }> = [
          {
            type: 'approval.approved',
            payload: {
              approvalId: approval.id,
              nodeId: approval.approvalNodeId,
              targetActionNodeId: approval.targetActionNodeId,
              decidedByUserId: actorUserId,
              proposalDigest: approval.proposalDigest,
              decisionReason: reason,
            },
          },
          {
            type: 'node.succeeded',
            payload: {
              nodeId: approval.approvalNodeId,
              nodeRunId: approvalNode.id,
              activePorts: ['default'],
            },
          },
        ];

        const nodeByLogicalId = new Map(allNodes.map((n) => [n.nodeId, n]));
        for (const readyId of resolution.newlyReadyNodeIds) {
          const target = nodeByLogicalId.get(readyId);
          if (!target) continue;
          await tx.nodeRun.update({ where: { id: target.id }, data: { status: 'READY' } });
          await tx.outbox.create({
            data: {
              workspaceId,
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
              reason: 'approval_granted',
            },
          });
        }

        const refreshedNodes = await tx.nodeRun.findMany({
          where: { runId: run.id },
          select: { status: true },
        });
        let nextRunStatus = run.status as WorkflowRunStatus;
        const nonTerminal = evaluateWorkflowRunNonTerminalStatus({
          currentRunStatus: run.status as WorkflowRunStatus,
          stopReason: run.stopReason,
          nodeStatuses: refreshedNodes.map((n) => n.status as NodeRunStatus),
        });
        if (nonTerminal === 'RUNNING') {
          await tx.workflowRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
          nextRunStatus = 'RUNNING';
          events.push({
            type: 'run.resumed',
            payload: { approvalId: approval.id, nodeId: approval.approvalNodeId },
          });
        }

        await appendExecutionEvents(tx, workspaceId, run.id, events);
        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'approval.approved',
          resourceType: 'approval',
          resourceId: approval.id,
          metadata: {
            runId: run.id,
            approvalNodeId: approval.approvalNodeId,
            targetActionNodeId: approval.targetActionNodeId,
            destination: approval.destination,
            proposalDigest: approval.proposalDigest,
            transportMode: approval.transportMode,
            decisionReason: reason,
          },
        });

        return {
          kind: 'decided' as const,
          approval: toApprovalSummary(updatedApproval),
          runStatus: nextRunStatus,
        };
      }

      // REJECT branch
      const updatedApproval = await tx.approval.update({
        where: { id: approval.id },
        data: {
          status: 'REJECTED',
          decision: 'REJECT',
          decisionReason: reason,
          decidedByUserId: actorUserId,
          decidedAt: now,
        },
        include: {
          workflowVersion: { select: { version: true, workflow: { select: { name: true } } } },
          decidedBy: { select: { email: true } },
        },
      });

      const events: Array<{ type: string; payload: Record<string, unknown> }> = [
        {
          type: 'approval.rejected',
          payload: {
            approvalId: approval.id,
            nodeId: approval.approvalNodeId,
            targetActionNodeId: approval.targetActionNodeId,
            decidedByUserId: actorUserId,
            proposalDigest: approval.proposalDigest,
            rejectionBehavior: approval.rejectionBehavior,
            decisionReason: reason,
          },
        },
      ];

      let nextRunStatus = run.status as WorkflowRunStatus;

      if (approval.rejectionBehavior === 'skip_target') {
        await tx.nodeRun.update({
          where: { id: approvalNode.id },
          data: {
            status: 'SKIPPED',
            completedAt: now,
            output: {
              approvalId: approval.id,
              status: 'REJECTED',
              decision: 'REJECT',
              decidedByUserId: actorUserId,
              decidedAt: now.toISOString(),
              rejectionBehavior: 'skip_target',
              decisionReason: reason,
            } as Prisma.InputJsonValue,
          },
        });
        events.push({
          type: 'node.skipped',
          payload: { nodeId: approval.approvalNodeId, reason: 'approval_rejected_skip_target' },
        });

        const [allNodes, allEdges] = await Promise.all([
          tx.nodeRun.findMany({
            where: { runId: run.id },
            select: { id: true, nodeId: true, status: true, dispatchGeneration: true },
          }),
          tx.edgeRun.findMany({
            where: { runId: run.id },
            select: { fromNodeId: true, toNodeId: true, port: true, state: true },
          }),
        ]);
        const resolution = resolveAfterApprovalSkipped({
          nodes: allNodes.map((n) => ({ nodeId: n.nodeId, status: n.status as NodeRunStatus })),
          edges: allEdges.map((e) => ({
            fromNodeId: e.fromNodeId,
            toNodeId: e.toNodeId,
            port: e.port,
            state: e.state as EdgeRunState,
          })),
          approvalNodeId: approval.approvalNodeId,
          runStopActive: false,
          approvalTargetByApprovalNode: approvalTargetMap,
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
        for (const readyId of resolution.newlyReadyNodeIds) {
          const target = nodeByLogicalId.get(readyId);
          if (!target) continue;
          await tx.nodeRun.update({ where: { id: target.id }, data: { status: 'READY' } });
          await tx.outbox.create({
            data: {
              workspaceId,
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
            payload: { nodeId: readyId, nodeRunId: target.id },
          });
        }

        const refreshed = await tx.nodeRun.findMany({
          where: { runId: run.id },
          select: { status: true },
        });
        const finalStatus = evaluateWorkflowRunFinalStatus({
          currentRunStatus: run.status as WorkflowRunStatus,
          stopReason: run.stopReason,
          nodeStatuses: refreshed.map((n) => n.status),
        });
        if (finalStatus) {
          await tx.workflowRun.update({
            where: { id: run.id },
            data: { status: finalStatus, completedAt: now },
          });
          nextRunStatus = finalStatus;
          events.push({ type: `run.${finalStatus.toLowerCase()}`, payload: { runId: run.id } });
        } else {
          const nonTerminal = evaluateWorkflowRunNonTerminalStatus({
            currentRunStatus: run.status as WorkflowRunStatus,
            stopReason: run.stopReason,
            nodeStatuses: refreshed.map((n) => n.status as NodeRunStatus),
          });
          if (nonTerminal === 'RUNNING') {
            await tx.workflowRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
            nextRunStatus = 'RUNNING';
            events.push({ type: 'run.resumed', payload: { approvalId: approval.id } });
          }
        }
      } else {
        // Default: fail_run
        await tx.nodeRun.update({
          where: { id: approvalNode.id },
          data: {
            status: 'FAILED',
            errorClass: 'PERMANENT',
            errorCode: 'APPROVAL_REJECTED',
            errorMessage: reason ?? 'Approval was rejected by an authorized reviewer.',
            completedAt: now,
          },
        });
        const stopReason = 'APPROVAL_REJECTED';
        await tx.workflowRun.update({
          where: { id: run.id },
          data: {
            stopReason,
            errorCode: 'APPROVAL_REJECTED',
            errorMessage: reason ?? `Approval "${approval.approvalNodeId}" was rejected.`,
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
        const otherPending = await tx.approval.findMany({
          where: { workspaceId, runId: run.id, status: 'PENDING' },
          select: { id: true },
        });
        if (otherPending.length > 0) {
          await tx.approval.updateMany({
            where: { id: { in: otherPending.map((a) => a.id) }, status: 'PENDING' },
            data: { status: 'CANCELLED' },
          });
        }
        events.push({
          type: 'node.failed',
          payload: {
            nodeId: approval.approvalNodeId,
            errorCode: 'APPROVAL_REJECTED',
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
          nextRunStatus = finalStatus;
          events.push({
            type: `run.${finalStatus.toLowerCase()}`,
            payload: { reason: stopReason, errorCode: 'APPROVAL_REJECTED' },
          });
        }
      }

      await appendExecutionEvents(tx, workspaceId, run.id, events);
      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'approval.rejected',
        resourceType: 'approval',
        resourceId: approval.id,
        metadata: {
          runId: run.id,
          approvalNodeId: approval.approvalNodeId,
          targetActionNodeId: approval.targetActionNodeId,
          destination: approval.destination,
          proposalDigest: approval.proposalDigest,
          rejectionBehavior: approval.rejectionBehavior,
          decisionReason: reason,
        },
      });

      return {
        kind: 'decided' as const,
        approval: toApprovalSummary(updatedApproval),
        runStatus: nextRunStatus,
      };
    });

    return withSpan(
      'approval.decide',
      {
        tracerName: '@flowforge/api',
        attributes: {
          'flowforge.approval.decision': input.decision,
        },
      },
      async () => {
        if (txOutcome.kind === 'forbidden') {
          throw new ForbiddenException(txOutcome.message);
        }
        if (txOutcome.kind === 'not_found') {
          throw new NotFoundException('Approval not found.');
        }
        if (txOutcome.kind === 'conflict') {
          throw new ConflictException(txOutcome.message);
        }

        const outcomeLabel = txOutcome.approval.status.toLowerCase();
        this.metricsService?.metrics.approvalsDecidedTotal
          .labels(input.decision, outcomeLabel)
          .inc();
        if (txOutcome.approval.decidedAt && txOutcome.approval.createdAt) {
          const waitSec = Math.max(
            0,
            (new Date(txOutcome.approval.decidedAt).getTime() -
              new Date(txOutcome.approval.createdAt).getTime()) /
              1000,
          );
          this.metricsService?.metrics.approvalWaitDurationSeconds
            .labels(input.decision)
            .observe(waitSec);
        }

        return { approval: txOutcome.approval, runStatus: txOutcome.runStatus };
      },
    );
  }
}
