import type { Queue } from 'bullmq';
import { AtomicQuotaManager } from '@flowforge/agent';
import {
  CredentialMetadataSchema,
  WorkflowDefinitionSchema,
  buildWorkflowNodeJobId,
  type EdgeRunState,
  type NodeRunStatus,
  type WorkflowDefinition,
  type WorkflowNodeJobPayload,
  type WorkflowRunStatus,
} from '@flowforge/contracts';
import {
  createDefaultConnectorRegistry,
  type ConnectorPolicy,
  type ConnectorRegistry,
  type CredentialCipher,
  type ReconciliationResult,
  type ResolvedCredential,
} from '@flowforge/connectors';
import {
  appendExecutionEvents,
  getDbNow,
  lockWorkflowRunForUpdate,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import {
  DEFAULT_RETRY_POLICY,
  buildApprovalTargetMap,
  evaluateRetryDecision,
  evaluateWorkflowRunFinalStatus,
  planFailureStop,
  resolveAfterNodeSuccess,
  type RetryPolicyConfig,
} from '@flowforge/engine';
import {
  sanitizeErrorMessage,
  withSpan,
  type FlowForgeMetrics,
  type Logger,
} from '@flowforge/telemetry';

export interface RecoveryReconcilerOptions {
  readonly prisma: PrismaClient;
  readonly queue: Queue<WorkflowNodeJobPayload>;
  readonly logger: Logger;
  readonly connectorRegistry?: ConnectorRegistry;
  readonly credentialCipher?: CredentialCipher | null;
  readonly connectorPolicy?: ConnectorPolicy;
  readonly reconcileGraceMs?: number;
  readonly defaultMaxAttempts?: number;
  readonly retryPolicy?: RetryPolicyConfig;
  readonly randomFn?: () => number;
  readonly metrics?: FlowForgeMetrics;
}

const HEALTHY_QUEUE_STATES = new Set([
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
]);

function extractNodeMaxAttempts(definition: unknown, nodeId: string, fallback: number): number {
  const def = definition as Partial<WorkflowDefinition> | null;
  if (!def || !Array.isArray(def.nodes)) {
    return fallback;
  }
  const node = def.nodes.find((n) => n.id === nodeId);
  const cfg = node?.config as { maxRetries?: unknown } | undefined;
  if (
    typeof cfg?.maxRetries === 'number' &&
    Number.isInteger(cfg.maxRetries) &&
    cfg.maxRetries >= 0
  ) {
    // maxRetries = number of retries AFTER the initial attempt -> total attempts = maxRetries + 1.
    return Math.min(10, cfg.maxRetries + 1);
  }
  return fallback;
}

/**
 * Scheduler recovery & reconciliation services.
 * All operations are safe under multiple concurrent scheduler instances,
 * bounded per tick, idempotent, and follow the canonical `workflow_runs FOR UPDATE`
 * locking order.
 */
export class RecoveryReconciler {
  private readonly prisma: PrismaClient;
  private readonly queue: Queue<WorkflowNodeJobPayload>;
  private readonly logger: Logger;
  private readonly connectorRegistry: ConnectorRegistry;
  private readonly credentialCipher: CredentialCipher | null;
  private readonly connectorPolicy: ConnectorPolicy;
  private readonly reconcileGraceMs: number;
  private readonly defaultMaxAttempts: number;
  private readonly retryPolicy: RetryPolicyConfig;
  private readonly randomFn: () => number;
  private readonly metrics?: FlowForgeMetrics;

  constructor(options: RecoveryReconcilerOptions) {
    this.prisma = options.prisma;
    this.queue = options.queue;
    this.logger = options.logger;
    this.connectorRegistry = options.connectorRegistry ?? createDefaultConnectorRegistry();
    this.credentialCipher = options.credentialCipher ?? null;
    this.connectorPolicy = options.connectorPolicy ?? {
      fixtureModeEnabled: true,
      allowLiveWrites: false,
      httpAllowedHosts: [],
      httpAllowedPorts: [443],
      requestTimeoutMs: 5_000,
    };
    this.reconcileGraceMs = options.reconcileGraceMs ?? 15_000;
    this.defaultMaxAttempts = options.defaultMaxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts;
    this.retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
    this.randomFn = options.randomFn ?? Math.random;
    this.metrics = options.metrics;
  }

  /**
   * Releases expired dispatcher claims so another scheduler can pick them up.
   */
  async reapExpiredOutboxClaims(batchSize = 25): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const resetRows = await tx.$queryRaw<Array<{ id: string }>>`
        WITH expired AS (
          SELECT "id"
          FROM "outbox"
          WHERE "status" = 'CLAIMED'::"OutboxStatus"
            AND "claim_until" <= NOW()
          ORDER BY "claim_until" ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "outbox" AS o
        SET
          "status" = 'PENDING'::"OutboxStatus",
          "claim_owner" = NULL,
          "claim_until" = NULL,
          "available_at" = NOW(),
          "last_error" = COALESCE(o."last_error", 'Dispatcher claim expired; recovered.'),
          "updated_at" = NOW()
        FROM expired e
        WHERE o."id" = e."id"
        RETURNING o."id"
      `;

      if (resetRows.length > 0) {
        this.logger.info(
          { event: 'outbox_claims_reaped', count: resetRows.length },
          'Recovered expired outbox dispatcher claims',
        );
      }

      return resetRows.length;
    });
  }

  /**
   * Promotes due `RETRY_WAIT` nodes into `READY` with a new dispatch generation
   * and writes the corresponding transactional outbox record.
   */
  async promoteDueRetries(batchSize = 25): Promise<number> {
    const candidates = await this.prisma.$queryRaw<
      Array<{ id: string; workspace_id: string; run_id: string }>
    >`
      SELECT "id", "workspace_id", "run_id"
      FROM "node_runs"
      WHERE "status" = 'RETRY_WAIT'::"NodeRunStatus"
        AND "next_attempt_at" <= NOW()
      ORDER BY "next_attempt_at" ASC
      LIMIT ${batchSize}
    `;

    let promoted = 0;
    for (const candidate of candidates) {
      const didPromote = await this.prisma.$transaction(async (tx) => {
        const locked = await lockWorkflowRunForUpdate(tx, candidate.workspace_id, candidate.run_id);
        if (!locked) {
          return false;
        }

        const now = await getDbNow(tx);
        const run = await tx.workflowRun.findUnique({
          where: { id: candidate.run_id },
          select: { id: true, status: true, stopReason: true },
        });
        const node = await tx.nodeRun.findUnique({
          where: { id: candidate.id },
          select: {
            id: true,
            nodeId: true,
            status: true,
            nextAttemptAt: true,
            dispatchGeneration: true,
          },
        });

        if (
          !run ||
          !node ||
          node.status !== 'RETRY_WAIT' ||
          !node.nextAttemptAt ||
          node.nextAttemptAt.getTime() > now.getTime()
        ) {
          return false;
        }

        if (run.status === 'CANCEL_REQUESTED' || run.stopReason !== null) {
          await tx.nodeRun.update({
            where: { id: node.id },
            data: {
              status: 'CANCELLED',
              nextAttemptAt: null,
              completedAt: now,
            },
          });

          const allNodes = await tx.nodeRun.findMany({
            where: { runId: run.id },
            select: { status: true },
          });
          const nextRunStatus = evaluateWorkflowRunFinalStatus({
            currentRunStatus: run.status as WorkflowRunStatus,
            stopReason: run.stopReason,
            nodeStatuses: allNodes.map((n) => n.status),
          });

          const events: Array<{ type: string; payload: Record<string, unknown> }> = [
            {
              type: 'node.cancelled',
              payload: { nodeId: node.nodeId, nodeRunId: node.id, reason: 'run_stopping' },
            },
          ];

          if (nextRunStatus) {
            await tx.workflowRun.update({
              where: { id: run.id },
              data: { status: nextRunStatus, completedAt: now },
            });
            events.push({
              type: `run.${nextRunStatus.toLowerCase()}`,
              payload: {
                nodeId: node.nodeId,
                nodeRunId: node.id,
                reason: run.stopReason ?? 'cancelled',
              },
            });
          }

          await appendExecutionEvents(tx, candidate.workspace_id, run.id, events);
          return false;
        }

        const nextGen = node.dispatchGeneration + 1;
        await tx.nodeRun.update({
          where: { id: node.id },
          data: {
            status: 'READY',
            dispatchGeneration: nextGen,
            nextAttemptAt: null,
          },
        });

        await tx.outbox.create({
          data: {
            workspaceId: candidate.workspace_id,
            runId: run.id,
            nodeRunId: node.id,
            kind: 'DISPATCH_NODE',
            dispatchGeneration: nextGen,
            status: 'PENDING',
            availableAt: now,
          },
        });

        await appendExecutionEvents(tx, candidate.workspace_id, run.id, [
          {
            type: 'node.ready',
            payload: {
              nodeId: node.nodeId,
              nodeRunId: node.id,
              dispatchGeneration: nextGen,
              reason: 'retry_due',
            },
          },
        ]);

        return true;
      });

      if (didPromote) {
        promoted += 1;
      }
    }

    return promoted;
  }

  /**
   * Detects expired worker execution leases using authoritative DB time (`NOW()`),
   * records the lost attempt as `LEASE_LOST`, and either schedules a retry with a new
   * dispatch generation or terminates the node/run when the attempt budget is exhausted.
   */
  async reapExpiredWorkerLeases(batchSize = 25): Promise<number> {
    const candidates = await this.prisma.$queryRaw<
      Array<{ id: string; workspace_id: string; run_id: string }>
    >`
      SELECT "id", "workspace_id", "run_id"
      FROM "node_runs"
      WHERE "status" = 'RUNNING'::"NodeRunStatus"
        AND "lease_until" <= NOW()
      ORDER BY "lease_until" ASC
      LIMIT ${batchSize}
    `;

    let recovered = 0;
    for (const candidate of candidates) {
      // Check OUTSIDE any DB transaction whether this expired node has an IN_FLIGHT external effect.
      // Read-only reconciliation calls must never hold PostgreSQL row locks.
      const inFlightEffect = await this.prisma.effect.findFirst({
        where: {
          workspaceId: candidate.workspace_id,
          runId: candidate.run_id,
          nodeRunId: candidate.id,
          status: 'IN_FLIGHT',
        },
        include: {
          run: {
            select: {
              input: true,
              workflowVersion: { select: { definition: true } },
              nodeRuns: { select: { nodeId: true, status: true, output: true } },
            },
          },
          nodeRun: { select: { nodeId: true, nodeType: true, fenceToken: true } },
        },
      });

      let externalReconciliation: {
        effectId: string;
        capturedFenceToken: bigint;
        result: ReconciliationResult;
      } | null = null;

      if (inFlightEffect) {
        let reconResult: ReconciliationResult = {
          status: 'uncertain',
          note: 'Connector does not expose read-only reconciliation for this effect.',
        };

        const parsedDef = WorkflowDefinitionSchema.safeParse(
          inFlightEffect.run.workflowVersion.definition,
        );
        const nodeDef = parsedDef.success
          ? parsedDef.data.nodes.find((n) => n.id === inFlightEffect.nodeRun.nodeId)
          : undefined;
        const connector = nodeDef
          ? this.connectorRegistry.get(nodeDef.type as Parameters<ConnectorRegistry['get']>[0])
          : undefined;

        if (connector?.reconcile && nodeDef) {
          const cfg = (nodeDef.config ?? {}) as Record<string, unknown>;
          let credential: ResolvedCredential | undefined;
          const credRef =
            typeof cfg.credentialRef === 'string' && cfg.credentialRef.trim().length > 0
              ? cfg.credentialRef.trim()
              : null;

          if (credRef) {
            const credRow = await this.prisma.credential.findFirst({
              where: { id: credRef, workspaceId: candidate.workspace_id, revokedAt: null },
            });
            if (credRow && this.credentialCipher) {
              try {
                const secret = this.credentialCipher.decryptSecret(
                  {
                    ciphertext: Buffer.from(credRow.ciphertext),
                    nonce: Buffer.from(credRow.nonce),
                    authTag: Buffer.from(credRow.authTag),
                    keyVersion: credRow.keyVersion,
                  },
                  {
                    workspaceId: candidate.workspace_id,
                    credentialId: credRow.id,
                    type: credRow.type,
                  },
                );
                const metaParsed = CredentialMetadataSchema.safeParse(credRow.metadata ?? {});
                credential = {
                  id: credRow.id,
                  workspaceId: candidate.workspace_id,
                  type: credRow.type,
                  label: credRow.label,
                  isFixture: credRow.isFixture,
                  metadata: metaParsed.success ? metaParsed.data : {},
                  secret,
                };
              } catch {
                reconResult = {
                  status: 'uncertain',
                  note: 'Unable to decrypt credential during read-only reconciliation.',
                };
              }
            }
          }

          if (!credRef || credential) {
            const allNodeOutputs: Record<string, Record<string, unknown>> = {};
            for (const nr of inFlightEffect.run.nodeRuns) {
              if (
                nr.status === 'SUCCEEDED' &&
                nr.output !== null &&
                typeof nr.output === 'object' &&
                !Array.isArray(nr.output)
              ) {
                allNodeOutputs[nr.nodeId] = nr.output as Record<string, unknown>;
              }
            }
            const safeInput =
              inFlightEffect.run.input !== null &&
              typeof inFlightEffect.run.input === 'object' &&
              !Array.isArray(inFlightEffect.run.input)
                ? (inFlightEffect.run.input as Record<string, unknown>)
                : {};

            try {
              reconResult = await connector.reconcile(cfg, {
                workspaceId: candidate.workspace_id,
                runId: candidate.run_id,
                nodeId: nodeDef.id,
                logicalEffectKey: inFlightEffect.logicalEffectKey,
                credential,
                transportMode: inFlightEffect.transportMode === 'live' ? 'live' : 'fixture',
                policy: this.connectorPolicy,
                signal: AbortSignal.timeout(this.connectorPolicy.requestTimeoutMs),
                refContext: { input: safeInput, prev: {}, nodes: allNodeOutputs },
              });
            } catch (err) {
              reconResult = {
                status: 'uncertain',
                note: sanitizeErrorMessage(err).slice(0, 240),
              };
            }
          }
        }

        externalReconciliation = {
          effectId: inFlightEffect.id,
          capturedFenceToken: inFlightEffect.nodeRun.fenceToken,
          result: reconResult,
        };
      }

      const didRecover = await this.prisma.$transaction(async (tx) => {
        const locked = await lockWorkflowRunForUpdate(tx, candidate.workspace_id, candidate.run_id);
        if (!locked) {
          return false;
        }

        const now = await getDbNow(tx);
        const run = await tx.workflowRun.findUnique({
          where: { id: candidate.run_id },
          include: {
            workflowVersion: { select: { definition: true } },
          },
        });
        const node = await tx.nodeRun.findUnique({
          where: { id: candidate.id },
        });

        if (
          !run ||
          !node ||
          node.status !== 'RUNNING' ||
          !node.leaseUntil ||
          node.leaseUntil.getTime() > now.getTime()
        ) {
          return false;
        }

        // If we performed an external effect reconciliation check, re-verify the fence token
        // and IN_FLIGHT status under the lock before applying the outcome.
        if (externalReconciliation) {
          if (node.fenceToken !== externalReconciliation.capturedFenceToken) {
            return false;
          }
          const effect = await tx.effect.findFirst({
            where: {
              id: externalReconciliation.effectId,
              workspaceId: candidate.workspace_id,
              runId: run.id,
              status: 'IN_FLIGHT',
            },
          });
          if (!effect) {
            return false;
          }

          await tx.nodeAttempt.updateMany({
            where: {
              nodeRunId: node.id,
              fenceToken: node.fenceToken,
              status: 'RUNNING',
            },
            data: {
              status: 'LEASE_LOST',
              errorClass: 'LEASE_LOST',
              errorCode: 'WORKER_LEASE_EXPIRED',
              errorMessage: 'Worker lease expired during external side-effect execution.',
              completedAt: now,
            },
          });

          const existingLog = Array.isArray(effect.reconciliationLog)
            ? [...effect.reconciliationLog]
            : [];
          existingLog.push({
            at: now.toISOString(),
            source: 'scheduler_lease_recovery',
            status: externalReconciliation.result.status,
            externalRef: externalReconciliation.result.externalRef ?? null,
            note: externalReconciliation.result.note.slice(0, 240),
          });

          const reconEvents: Array<{ type: string; payload: Record<string, unknown> }> = [
            {
              type: 'node.lease_lost',
              payload: {
                nodeId: node.nodeId,
                nodeRunId: node.id,
                fenceToken: node.fenceToken.toString(),
                previousWorkerId: node.leaseOwner,
                attemptCount: node.attemptCount,
              },
            },
          ];

          if (externalReconciliation.result.status === 'confirmed') {
            const confirmedOutput = externalReconciliation.result.output ?? {
              reconciled: true,
              externalRef: externalReconciliation.result.externalRef ?? null,
            };

            await tx.effect.update({
              where: { id: effect.id },
              data: {
                status: 'CONFIRMED',
                externalRef: externalReconciliation.result.externalRef ?? effect.externalRef,
                outcome: confirmedOutput as Prisma.InputJsonValue,
                resolvedAt: now,
                reconciliationCount: { increment: 1 },
                reconciliationLog: existingLog as Prisma.InputJsonValue,
              },
            });

            await tx.nodeRun.update({
              where: { id: node.id },
              data: {
                status: 'SUCCEEDED',
                output: confirmedOutput as Prisma.InputJsonValue,
                leaseOwner: null,
                leaseUntil: null,
                fenceToken: { increment: 1n },
                errorClass: null,
                errorCode: null,
                errorMessage: null,
                completedAt: now,
              },
            });

            reconEvents.push(
              {
                type: 'effect.reconciled_confirmed',
                payload: {
                  effectId: effect.id,
                  nodeId: node.nodeId,
                  logicalEffectKey: effect.logicalEffectKey,
                  externalRef: externalReconciliation.result.externalRef ?? null,
                },
              },
              {
                type: 'node.succeeded',
                payload: {
                  nodeId: node.nodeId,
                  nodeRunId: node.id,
                  reconciled: true,
                  activePorts: ['default'],
                },
              },
            );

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

            await tx.auditEvent.create({
              data: {
                workspaceId: candidate.workspace_id,
                actorUserId: null,
                action: 'effect.confirmed',
                resourceType: 'effect',
                resourceId: effect.id,
                metadata: {
                  runId: run.id,
                  nodeId: node.nodeId,
                  logicalEffectKey: effect.logicalEffectKey,
                  externalRef: externalReconciliation.result.externalRef ?? null,
                  reconciled: true,
                },
              },
            });

            const resolution = resolveAfterNodeSuccess({
              nodes: allNodes.map((n) => ({ nodeId: n.nodeId, status: n.status as NodeRunStatus })),
              edges: allEdges.map((e) => ({
                fromNodeId: e.fromNodeId,
                toNodeId: e.toNodeId,
                port: e.port,
                state: e.state as EdgeRunState,
              })),
              completedNodeId: node.nodeId,
              activePorts: ['default'],
              runStopActive: run.stopReason !== null,
              approvalTargetByApprovalNode: buildApprovalTargetMap(
                run.workflowVersion.definition as unknown as WorkflowDefinition,
              ),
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
              reconEvents.push({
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
              reconEvents.push({
                type: 'node.cancelled',
                payload: { nodeId: cancelledId, nodeRunId: target.id, reason: 'run_stopping' },
              });
            }
            for (const readyId of resolution.newlyReadyNodeIds) {
              const target = nodeByLogicalId.get(readyId);
              if (!target) continue;
              await tx.nodeRun.update({ where: { id: target.id }, data: { status: 'READY' } });
              await tx.outbox.create({
                data: {
                  workspaceId: candidate.workspace_id,
                  runId: run.id,
                  nodeRunId: target.id,
                  kind: 'DISPATCH_NODE',
                  dispatchGeneration: target.dispatchGeneration,
                  status: 'PENDING',
                  availableAt: now,
                },
              });
              reconEvents.push({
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
              reconEvents.push({
                type: `run.${finalStatus.toLowerCase()}`,
                payload: { runId: run.id, reconciled: true },
              });
            }

            await appendExecutionEvents(tx, candidate.workspace_id, run.id, reconEvents);
            return true;
          }

          if (externalReconciliation.result.status === 'uncertain') {
            await tx.effect.update({
              where: { id: effect.id },
              data: {
                status: 'NEEDS_REVIEW',
                errorCode: 'EFFECT_OUTCOME_UNCERTAIN',
                errorMessage: externalReconciliation.result.note.slice(0, 500),
                reconciliationCount: { increment: 1 },
                reconciliationLog: existingLog as Prisma.InputJsonValue,
              },
            });
            await tx.nodeRun.update({
              where: { id: node.id },
              data: {
                status: 'NEEDS_REVIEW',
                leaseOwner: null,
                leaseUntil: null,
                fenceToken: { increment: 1n },
                errorClass: 'UNKNOWN_UNSAFE',
                errorCode: 'EFFECT_OUTCOME_UNCERTAIN',
                errorMessage: externalReconciliation.result.note.slice(0, 500),
                completedAt: now,
              },
            });

            const stopReason = 'EFFECT_NEEDS_REVIEW';
            await tx.workflowRun.update({
              where: { id: run.id },
              data: {
                stopReason,
                errorCode: 'EFFECT_OUTCOME_UNCERTAIN',
                errorMessage: `Node "${node.nodeId}" effect outcome could not be confirmed safely; manual review required.`,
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

            await tx.auditEvent.create({
              data: {
                workspaceId: candidate.workspace_id,
                actorUserId: null,
                action: 'effect.needs_review',
                resourceType: 'effect',
                resourceId: effect.id,
                metadata: {
                  runId: run.id,
                  nodeId: node.nodeId,
                  logicalEffectKey: effect.logicalEffectKey,
                  note: externalReconciliation.result.note.slice(0, 240),
                  reconciled: true,
                },
              },
            });

            reconEvents.push(
              {
                type: 'effect.needs_review',
                payload: {
                  effectId: effect.id,
                  nodeId: node.nodeId,
                  logicalEffectKey: effect.logicalEffectKey,
                  note: externalReconciliation.result.note.slice(0, 240),
                },
              },
              {
                type: 'node.needs_review',
                payload: {
                  nodeId: node.nodeId,
                  nodeRunId: node.id,
                  errorCode: 'EFFECT_OUTCOME_UNCERTAIN',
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
              reconEvents.push({
                type: `run.${finalStatus.toLowerCase()}`,
                payload: { reason: stopReason, errorCode: 'EFFECT_OUTCOME_UNCERTAIN' },
              });
            }

            await appendExecutionEvents(tx, candidate.workspace_id, run.id, reconEvents);
            return true;
          }

          // 'not_found' -> confirmed absent externally; mark DEFINITELY_FAILED and fall through
          // to normal retry-budget evaluation below.
          await tx.effect.update({
            where: { id: effect.id },
            data: {
              status: 'DEFINITELY_FAILED',
              errorCode: 'EFFECT_NOT_FOUND_ON_RECONCILE',
              errorMessage: externalReconciliation.result.note.slice(0, 500),
              resolvedAt: now,
              reconciliationCount: { increment: 1 },
              reconciliationLog: existingLog as Prisma.InputJsonValue,
            },
          });
        }

        // Record the lost attempt preserving full attempt history.
        await tx.nodeAttempt.updateMany({
          where: {
            nodeRunId: node.id,
            fenceToken: node.fenceToken,
            status: 'RUNNING',
          },
          data: {
            status: 'LEASE_LOST',
            errorClass: 'LEASE_LOST',
            errorCode: 'WORKER_LEASE_EXPIRED',
            errorMessage: 'Worker lease expired before completion commit.',
            completedAt: now,
          },
        });

        const events: Array<{ type: string; payload: Record<string, unknown> }> = [
          {
            type: 'node.lease_lost',
            payload: {
              nodeId: node.nodeId,
              nodeRunId: node.id,
              fenceToken: node.fenceToken.toString(),
              previousWorkerId: node.leaseOwner,
              attemptCount: node.attemptCount,
            },
          },
        ];

        const stopActive = run.status === 'CANCEL_REQUESTED' || run.stopReason !== null;
        if (stopActive) {
          await tx.nodeRun.update({
            where: { id: node.id },
            data: {
              status: 'CANCELLED',
              leaseOwner: null,
              leaseUntil: null,
              completedAt: now,
              errorClass: 'LEASE_LOST',
              errorCode: 'WORKER_LEASE_EXPIRED',
              errorMessage: 'Worker lease expired while run was stopping.',
            },
          });
          events.push({
            type: 'node.cancelled',
            payload: { nodeId: node.nodeId, nodeRunId: node.id, reason: 'lease_expired_on_stop' },
          });
        } else {
          const maxAttempts = extractNodeMaxAttempts(
            run.workflowVersion.definition,
            node.nodeId,
            this.defaultMaxAttempts,
          );
          const decision = evaluateRetryDecision({
            errorClass: 'LEASE_LOST',
            attemptCount: node.attemptCount,
            maxAttempts,
            nowMs: now.getTime(),
            policy: this.retryPolicy,
            randomFn: this.randomFn,
          });

          if (decision.shouldRetry) {
            const nextGen = node.dispatchGeneration + 1;
            const immediate = decision.delayMs <= 0;

            await tx.nodeRun.update({
              where: { id: node.id },
              data: {
                status: immediate ? 'READY' : 'RETRY_WAIT',
                dispatchGeneration: nextGen,
                leaseOwner: null,
                leaseUntil: null,
                nextAttemptAt: immediate ? null : decision.nextAttemptAt,
                errorClass: 'LEASE_LOST',
                errorCode: 'WORKER_LEASE_EXPIRED',
                errorMessage: 'Worker lease expired; retry scheduled.',
              },
            });

            if (immediate) {
              await tx.outbox.create({
                data: {
                  workspaceId: candidate.workspace_id,
                  runId: run.id,
                  nodeRunId: node.id,
                  kind: 'DISPATCH_NODE',
                  dispatchGeneration: nextGen,
                  status: 'PENDING',
                  availableAt: now,
                },
              });
              events.push({
                type: 'node.ready',
                payload: {
                  nodeId: node.nodeId,
                  nodeRunId: node.id,
                  dispatchGeneration: nextGen,
                  reason: 'lease_recovered',
                },
              });
            } else {
              events.push({
                type: 'node.retry_scheduled',
                payload: {
                  nodeId: node.nodeId,
                  nodeRunId: node.id,
                  dispatchGeneration: nextGen,
                  delayMs: decision.delayMs,
                  nextAttemptAt: decision.nextAttemptAt.toISOString(),
                  reason: 'lease_expired',
                },
              });
            }
          } else {
            await tx.nodeRun.update({
              where: { id: node.id },
              data: {
                status: 'FAILED',
                leaseOwner: null,
                leaseUntil: null,
                completedAt: now,
                errorClass: 'LEASE_LOST',
                errorCode: 'LEASE_BUDGET_EXHAUSTED',
                errorMessage: 'Worker lease expired and retry attempt budget was exhausted.',
              },
            });

            await tx.workflowRun.update({
              where: { id: run.id },
              data: {
                stopReason: run.stopReason ?? 'LEASE_BUDGET_EXHAUSTED',
                errorCode: 'LEASE_BUDGET_EXHAUSTED',
                errorMessage: `Node "${node.nodeId}" exhausted its attempt budget after worker lease expiry.`,
              },
            });

            const siblingNodes = await tx.nodeRun.findMany({
              where: { runId: run.id },
              select: { id: true, nodeId: true, status: true },
            });
            const toCancelNodeIds = planFailureStop(siblingNodes);
            if (toCancelNodeIds.length > 0) {
              await tx.nodeRun.updateMany({
                where: { runId: run.id, nodeId: { in: toCancelNodeIds } },
                data: { status: 'CANCELLED', nextAttemptAt: null, completedAt: now },
              });
            }

            events.push({
              type: 'node.failed',
              payload: {
                nodeId: node.nodeId,
                nodeRunId: node.id,
                errorClass: 'LEASE_LOST',
                errorCode: 'LEASE_BUDGET_EXHAUSTED',
                cancelledNodeIds: toCancelNodeIds,
              },
            });
          }
        }

        const refreshedRun = await tx.workflowRun.findUniqueOrThrow({
          where: { id: run.id },
          select: { status: true, stopReason: true },
        });
        const refreshedNodes = await tx.nodeRun.findMany({
          where: { runId: run.id },
          select: { status: true },
        });
        const finalStatus = evaluateWorkflowRunFinalStatus({
          currentRunStatus: refreshedRun.status as WorkflowRunStatus,
          stopReason: refreshedRun.stopReason,
          nodeStatuses: refreshedNodes.map((n) => n.status),
        });

        if (finalStatus) {
          await tx.workflowRun.update({
            where: { id: run.id },
            data: { status: finalStatus, completedAt: now },
          });
          events.push({
            type: `run.${finalStatus.toLowerCase()}`,
            payload: { reason: refreshedRun.stopReason },
          });
        }

        await appendExecutionEvents(tx, candidate.workspace_id, run.id, events);
        return true;
      });

      if (didRecover) {
        recovered += 1;
        this.metrics?.leaseRecoveriesTotal
          .labels(externalReconciliation ? 'effect_reconciled' : 'recovered')
          .inc();
        void withSpan(
          'scheduler.lease_recovery',
          {
            tracerName: '@flowforge/scheduler',
            attributes: {
              'flowforge.outcome': externalReconciliation ? 'effect_reconciled' : 'recovered',
            },
          },
          async () => undefined,
        );
        this.logger.info(
          {
            event: 'worker_lease_recovered',
            runId: candidate.run_id,
            nodeRunId: candidate.id,
          },
          'Recovered expired worker lease',
        );
      }
    }

    return recovered;
  }

  /**
   * Queue-to-database reconciliation for stale `READY` nodes whose current-generation
   * outbox row was marked `DISPATCHED` longer than `reconcileGraceMs` ago.
   *
   * Never touches healthy waiting/active/delayed jobs. Safely bumps `dispatchGeneration`
   * and writes a new outbox entry only when the transport job is missing or failed/completed.
   */
  async reconcileStaleReadyNodes(batchSize = 25): Promise<number> {
    const graceSeconds = Math.max(0.1, this.reconcileGraceMs / 1000);
    const stale = await this.prisma.$queryRaw<
      Array<{
        node_run_id: string;
        workspace_id: string;
        run_id: string;
        node_id: string;
        dispatch_generation: number;
      }>
    >`
      SELECT
        n."id" AS "node_run_id",
        n."workspace_id",
        n."run_id",
        n."node_id",
        n."dispatch_generation"
      FROM "node_runs" n
      INNER JOIN "outbox" o
        ON o."node_run_id" = n."id"
       AND o."kind" = 'DISPATCH_NODE'
       AND o."dispatch_generation" = n."dispatch_generation"
      WHERE n."status" = 'READY'::"NodeRunStatus"
        AND o."status" = 'DISPATCHED'::"OutboxStatus"
        AND o."dispatched_at" <= NOW() - make_interval(secs => ${graceSeconds})
      ORDER BY o."dispatched_at" ASC
      LIMIT ${batchSize}
    `;

    let redispatched = 0;
    for (const item of stale) {
      const jobId = buildWorkflowNodeJobId(item.node_run_id, item.dispatch_generation);
      let isHealthy = false;
      try {
        const job = await this.queue.getJob(jobId);
        if (job) {
          const state = await job.getState();
          isHealthy = HEALTHY_QUEUE_STATES.has(state);
        }
      } catch (error) {
        this.logger.warn(
          {
            event: 'reconcile_queue_probe_failed',
            nodeRunId: item.node_run_id,
            jobId,
            errorMessage: sanitizeErrorMessage(error),
          },
          'Skipping reconciliation because Valkey could not be probed',
        );
        continue;
      }

      if (isHealthy) {
        continue;
      }

      const didRedispatch = await this.prisma.$transaction(async (tx) => {
        const locked = await lockWorkflowRunForUpdate(tx, item.workspace_id, item.run_id);
        if (!locked) {
          return false;
        }

        const now = await getDbNow(tx);
        const run = await tx.workflowRun.findUnique({
          where: { id: item.run_id },
          select: { status: true, stopReason: true },
        });
        const node = await tx.nodeRun.findUnique({
          where: { id: item.node_run_id },
          select: { id: true, nodeId: true, status: true, dispatchGeneration: true },
        });

        if (
          !run ||
          !node ||
          node.status !== 'READY' ||
          node.dispatchGeneration !== item.dispatch_generation ||
          run.status === 'CANCEL_REQUESTED' ||
          run.stopReason !== null
        ) {
          return false;
        }

        const nextGen = node.dispatchGeneration + 1;
        await tx.nodeRun.update({
          where: { id: node.id },
          data: { dispatchGeneration: nextGen },
        });

        await tx.outbox.create({
          data: {
            workspaceId: item.workspace_id,
            runId: item.run_id,
            nodeRunId: node.id,
            kind: 'DISPATCH_NODE',
            dispatchGeneration: nextGen,
            status: 'PENDING',
            availableAt: now,
          },
        });

        await appendExecutionEvents(tx, item.workspace_id, item.run_id, [
          {
            type: 'node.reconciled_redispatch',
            payload: {
              nodeId: node.nodeId,
              nodeRunId: node.id,
              previousGeneration: item.dispatch_generation,
              dispatchGeneration: nextGen,
            },
          },
        ]);

        return true;
      });

      if (didRedispatch) {
        redispatched += 1;
        this.logger.info(
          {
            event: 'node_reconciled_redispatch',
            runId: item.run_id,
            nodeRunId: item.node_run_id,
            previousGeneration: item.dispatch_generation,
          },
          'Reconciled missing/lost queue dispatch for READY node',
        );
      }
    }

    return redispatched;
  }

  /**
   * Transitions overdue `PENDING` human approvals to `EXPIRED` using authoritative
   * PostgreSQL time (`NOW()`). Cancels dependent pending/waiting work and finalizes
   * the workflow run as `FAILED` once zero `RUNNING` siblings remain.
   */
  async reapExpiredApprovals(batchSize = 25): Promise<number> {
    const candidates = await this.prisma.$queryRaw<
      Array<{ id: string; workspace_id: string; run_id: string }>
    >`
      SELECT "id", "workspace_id", "run_id"
      FROM "approvals"
      WHERE "status" = 'PENDING'::"ApprovalStatus"
        AND "expires_at" <= NOW()
      ORDER BY "expires_at" ASC
      LIMIT ${batchSize}
    `;

    let expiredCount = 0;
    for (const candidate of candidates) {
      const didExpire = await this.prisma.$transaction(async (tx) => {
        const locked = await lockWorkflowRunForUpdate(tx, candidate.workspace_id, candidate.run_id);
        if (!locked) {
          return false;
        }

        const now = await getDbNow(tx);
        const approval = await tx.approval.findFirst({
          where: {
            id: candidate.id,
            workspaceId: candidate.workspace_id,
            runId: candidate.run_id,
          },
        });
        if (
          !approval ||
          approval.status !== 'PENDING' ||
          approval.expiresAt.getTime() > now.getTime()
        ) {
          return false;
        }

        const run = await tx.workflowRun.findUnique({
          where: { id: candidate.run_id },
          select: { id: true, status: true, stopReason: true, errorCode: true, errorMessage: true },
        });
        if (!run) {
          return false;
        }

        await tx.approval.update({
          where: { id: approval.id },
          data: { status: 'EXPIRED' },
        });

        await tx.nodeRun.updateMany({
          where: {
            id: approval.approvalNodeRunId,
            runId: run.id,
            status: 'WAITING_APPROVAL',
          },
          data: {
            status: 'FAILED',
            errorClass: 'TIMEOUT',
            errorCode: 'APPROVAL_EXPIRED',
            errorMessage: 'Approval window expired before an authorized reviewer decided.',
            completedAt: now,
          },
        });

        const stopReason = run.stopReason ?? 'APPROVAL_EXPIRED';
        const runIsTerminal =
          run.status === 'SUCCEEDED' ||
          run.status === 'FAILED' ||
          run.status === 'CANCELLED' ||
          run.status === 'NEEDS_REVIEW';

        const events: Array<{ type: string; payload: Record<string, unknown> }> = [
          {
            type: 'approval.expired',
            payload: {
              approvalId: approval.id,
              nodeId: approval.approvalNodeId,
              targetActionNodeId: approval.targetActionNodeId,
              expiresAt: approval.expiresAt.toISOString(),
            },
          },
          {
            type: 'node.failed',
            payload: {
              nodeId: approval.approvalNodeId,
              nodeRunId: approval.approvalNodeRunId,
              errorClass: 'TIMEOUT',
              errorCode: 'APPROVAL_EXPIRED',
            },
          },
        ];

        await tx.auditEvent.create({
          data: {
            workspaceId: candidate.workspace_id,
            actorUserId: null,
            action: 'approval.expired',
            resourceType: 'approval',
            resourceId: approval.id,
            metadata: {
              runId: run.id,
              approvalNodeId: approval.approvalNodeId,
              targetActionNodeId: approval.targetActionNodeId,
              destination: approval.destination,
              proposalDigest: approval.proposalDigest,
            },
          },
        });

        if (!runIsTerminal) {
          await tx.workflowRun.update({
            where: { id: run.id },
            data: {
              stopReason,
              errorCode: run.errorCode ?? 'APPROVAL_EXPIRED',
              errorMessage:
                run.errorMessage ??
                `Approval "${approval.approvalNodeId}" expired before a reviewer decided.`,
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

          const otherPending = await tx.approval.findMany({
            where: { workspaceId: candidate.workspace_id, runId: run.id, status: 'PENDING' },
            select: { id: true },
          });
          if (otherPending.length > 0) {
            await tx.approval.updateMany({
              where: { id: { in: otherPending.map((a) => a.id) }, status: 'PENDING' },
              data: { status: 'CANCELLED' },
            });
            for (const other of otherPending) {
              events.push({
                type: 'approval.cancelled',
                payload: { approvalId: other.id, reason: 'APPROVAL_EXPIRED' },
              });
            }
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

        await appendExecutionEvents(tx, candidate.workspace_id, run.id, events);
        return true;
      });

      if (didExpire) {
        expiredCount += 1;
        this.metrics?.approvalsDecidedTotal.labels('EXPIRE', 'expired').inc();
        void withSpan(
          'scheduler.approval_expire',
          {
            tracerName: '@flowforge/scheduler',
            attributes: { 'flowforge.approval.outcome': 'expired' },
          },
          async () => undefined,
        );
        this.logger.info(
          { event: 'approval_expired', approvalId: candidate.id, runId: candidate.run_id },
          'Expired overdue human approval and halted dependent action',
        );
      }
    }

    return expiredCount;
  }

  /**
   * Reconciles abandoned `RESERVED` AI quota rows conservatively into `SETTLED_UNKNOWN`
   * so crashed worker calls never silently reset token consumption to 0.
   */
  async reconcileAbandonedUsageReservations(staleAfterMs = 120_000): Promise<number> {
    const manager = new AtomicQuotaManager(this.prisma);
    const count = await manager.reconcileAbandonedReservations(staleAfterMs);
    if (count > 0) {
      this.logger.info(
        { event: 'ai_reservations_reconciled_unknown', count },
        'Conservatively settled abandoned AI usage reservations as SETTLED_UNKNOWN',
      );
    }
    return count;
  }
}
