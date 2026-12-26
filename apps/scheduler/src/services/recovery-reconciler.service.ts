import type { Queue } from 'bullmq';
import {
  buildWorkflowNodeJobId,
  type WorkflowDefinition,
  type WorkflowNodeJobPayload,
  type WorkflowRunStatus,
} from '@flowforge/contracts';
import {
  appendExecutionEvents,
  getDbNow,
  lockWorkflowRunForUpdate,
  type PrismaClient,
} from '@flowforge/database';
import {
  DEFAULT_RETRY_POLICY,
  evaluateRetryDecision,
  evaluateWorkflowRunFinalStatus,
  planFailureStop,
  type RetryPolicyConfig,
} from '@flowforge/engine';
import { sanitizeErrorMessage, type Logger } from '@flowforge/telemetry';

export interface RecoveryReconcilerOptions {
  readonly prisma: PrismaClient;
  readonly queue: Queue<WorkflowNodeJobPayload>;
  readonly logger: Logger;
  readonly reconcileGraceMs?: number;
  readonly defaultMaxAttempts?: number;
  readonly retryPolicy?: RetryPolicyConfig;
  readonly randomFn?: () => number;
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
  private readonly reconcileGraceMs: number;
  private readonly defaultMaxAttempts: number;
  private readonly retryPolicy: RetryPolicyConfig;
  private readonly randomFn: () => number;

  constructor(options: RecoveryReconcilerOptions) {
    this.prisma = options.prisma;
    this.queue = options.queue;
    this.logger = options.logger;
    this.reconcileGraceMs = options.reconcileGraceMs ?? 15_000;
    this.defaultMaxAttempts = options.defaultMaxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts;
    this.retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
    this.randomFn = options.randomFn ?? Math.random;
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
}
