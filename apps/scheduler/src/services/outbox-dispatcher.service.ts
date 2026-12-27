import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import {
  WORKFLOW_EXECUTION_QUEUE_NAME,
  buildWorkflowNodeJobId,
  type WorkflowNodeJobPayload,
} from '@flowforge/contracts';
import type { PrismaClient } from '@flowforge/database';
import {
  SpanKind,
  extractContextFromTraceparent,
  parseValidTraceparent,
  sanitizeErrorMessage,
  withSpan,
  type FlowForgeMetrics,
  type Logger,
} from '@flowforge/telemetry';

export interface ClaimedOutboxRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly nodeRunId: string;
  readonly dispatchGeneration: number;
  readonly attempts: number;
  readonly availableAt: Date;
  readonly traceparent: string | null;
}

export interface OutboxDispatchSummary {
  readonly claimed: number;
  readonly dispatched: number;
  readonly deferred: number;
  readonly claimLost: number;
}

export interface OutboxDispatcherOptions {
  readonly prisma: PrismaClient;
  readonly queue: Queue<WorkflowNodeJobPayload>;
  readonly logger: Logger;
  readonly dispatcherId?: string;
  readonly batchSize?: number;
  readonly claimTtlMs?: number;
  readonly queueName?: string;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly metrics?: FlowForgeMetrics;
  /**
   * Optional test-only hook invoked right after BullMQ enqueue and before
   * marking the outbox record dispatched, to verify crash-after-enqueue recovery.
   */
  readonly onAfterEnqueue?: (record: ClaimedOutboxRecord, jobId: string) => Promise<void>;
}

/**
 * Transactional Outbox Dispatcher.
 *
 * Guarantees:
 * - Short PostgreSQL transaction claims rows using `FOR UPDATE SKIP LOCKED` so
 *   concurrent scheduler instances never contend on or claim the same row.
 * - BullMQ enqueue executes strictly OUTSIDE database transactions.
 * - Conditional mark-dispatched checks `claim_owner` AND `claim_until > NOW()` so an
 *   expired dispatcher can never overwrite a recovered claim.
 * - BullMQ runs with `attempts: 1`; PostgreSQL owns all logical retry budgets.
 * - Queue payload carries only validated identifiers + generation (zero secrets/inputs).
 */
export class OutboxDispatcher {
  private readonly prisma: PrismaClient;
  private readonly queue: Queue<WorkflowNodeJobPayload>;
  private readonly logger: Logger;
  readonly dispatcherId: string;
  readonly batchSize: number;
  readonly claimTtlMs: number;
  readonly queueName: string;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly metrics?: FlowForgeMetrics;
  private readonly onAfterEnqueue?: OutboxDispatcherOptions['onAfterEnqueue'];

  constructor(options: OutboxDispatcherOptions) {
    this.prisma = options.prisma;
    this.queue = options.queue;
    this.logger = options.logger;
    this.dispatcherId = options.dispatcherId ?? `dispatcher-${randomUUID().slice(0, 8)}`;
    this.batchSize = options.batchSize ?? 25;
    this.claimTtlMs = options.claimTtlMs ?? 15_000;
    this.queueName = options.queueName ?? WORKFLOW_EXECUTION_QUEUE_NAME;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 15_000;
    this.metrics = options.metrics;
    this.onAfterEnqueue = options.onAfterEnqueue;
  }

  async claimBatch(limit: number = this.batchSize): Promise<ClaimedOutboxRecord[]> {
    const ttlSeconds = Math.max(1, this.claimTtlMs / 1000);
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.$queryRaw<
        Array<{
          id: string;
          workspace_id: string;
          run_id: string;
          node_run_id: string;
          dispatch_generation: number;
          attempts: number;
          available_at: Date;
          traceparent: string | null;
        }>
      >`
        WITH candidates AS (
          SELECT "id", "run_id"
          FROM "outbox"
          WHERE "status" = 'PENDING'::"OutboxStatus"
            AND "available_at" <= NOW()
          ORDER BY "available_at" ASC, "created_at" ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "outbox" AS o
        SET
          "status" = 'CLAIMED'::"OutboxStatus",
          "claim_owner" = ${this.dispatcherId},
          "claim_until" = NOW() + make_interval(secs => ${ttlSeconds}),
          "attempts" = o."attempts" + 1,
          "updated_at" = NOW()
        FROM candidates c
        LEFT JOIN "workflow_runs" wr ON wr."id" = c."run_id"
        WHERE o."id" = c."id"
        RETURNING
          o."id",
          o."workspace_id",
          o."run_id",
          o."node_run_id",
          o."dispatch_generation",
          o."attempts",
          o."available_at",
          wr."traceparent"
      `;

      return claimed.map((row) => ({
        id: row.id,
        workspaceId: row.workspace_id,
        runId: row.run_id,
        nodeRunId: row.node_run_id,
        dispatchGeneration: row.dispatch_generation,
        attempts: row.attempts,
        availableAt: row.available_at,
        traceparent: row.traceparent,
      }));
    });
  }

  async dispatchBatch(limit: number = this.batchSize): Promise<OutboxDispatchSummary> {
    const claimed = await this.claimBatch(limit);
    let dispatched = 0;
    let deferred = 0;
    let claimLost = 0;

    for (const record of claimed) {
      const jobId = buildWorkflowNodeJobId(record.nodeRunId, record.dispatchGeneration);
      const validTp = parseValidTraceparent(record.traceparent);
      const payload: WorkflowNodeJobPayload = {
        workspaceId: record.workspaceId,
        runId: record.runId,
        nodeRunId: record.nodeRunId,
        dispatchGeneration: record.dispatchGeneration,
        ...(validTp ? { traceparent: validTp.raw } : {}),
      };

      try {
        await withSpan(
          'outbox.dispatch',
          {
            kind: SpanKind.PRODUCER,
            parentContext: validTp ? extractContextFromTraceparent(validTp.raw) : undefined,
            attributes: {
              'messaging.system': 'bullmq',
              'messaging.destination.name': this.queueName,
              'flowforge.dispatch_generation': record.dispatchGeneration,
            },
            tracerName: '@flowforge/scheduler',
          },
          async () => {
            await this.queue.add('execute-node', payload, {
              jobId,
              attempts: 1,
              removeOnComplete: { count: 1000 },
              removeOnFail: { count: 1000 },
            });
          },
        );

        if (this.onAfterEnqueue) {
          await this.onAfterEnqueue(record, jobId);
        }

        const updatedRows = await this.prisma.$executeRaw`
          UPDATE "outbox"
          SET
            "status" = 'DISPATCHED'::"OutboxStatus",
            "dispatched_at" = NOW(),
            "last_error" = NULL,
            "updated_at" = NOW()
          WHERE "id" = ${record.id}::uuid
            AND "status" = 'CLAIMED'::"OutboxStatus"
            AND "claim_owner" = ${this.dispatcherId}
            AND "claim_until" > NOW()
        `;

        if (updatedRows === 1) {
          dispatched += 1;
          this.metrics?.outboxDispatchedTotal.labels('dispatched').inc();
          const delaySec = Math.max(0, (Date.now() - record.availableAt.getTime()) / 1000);
          this.metrics?.outboxDispatchDelaySeconds.observe(delaySec);
        } else {
          claimLost += 1;
          this.metrics?.outboxDispatchedTotal.labels('claim_lost').inc();
          this.logger.warn(
            {
              event: 'outbox_claim_lost_before_ack',
              dispatcherId: this.dispatcherId,
              outboxId: record.id,
              nodeRunId: record.nodeRunId,
              dispatchGeneration: record.dispatchGeneration,
            },
            'Outbox claim expired before dispatcher could mark DISPATCHED',
          );
        }
      } catch (error) {
        const sanitized = sanitizeErrorMessage(error);
        const backoffMs = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * Math.pow(2, Math.max(0, record.attempts - 1)),
        );
        const backoffSeconds = backoffMs / 1000;

        await this.prisma.$executeRaw`
          UPDATE "outbox"
          SET
            "status" = 'PENDING'::"OutboxStatus",
            "claim_owner" = NULL,
            "claim_until" = NULL,
            "available_at" = NOW() + make_interval(secs => ${backoffSeconds}),
            "last_error" = ${sanitized.slice(0, 512)},
            "updated_at" = NOW()
          WHERE "id" = ${record.id}::uuid
            AND "status" = 'CLAIMED'::"OutboxStatus"
            AND "claim_owner" = ${this.dispatcherId}
        `;

        deferred += 1;
        this.logger.warn(
          {
            event: 'outbox_dispatch_deferred',
            dispatcherId: this.dispatcherId,
            outboxId: record.id,
            queue: this.queueName,
            backoffMs,
            errorMessage: sanitized,
          },
          'Outbox enqueue failed; record preserved for retry',
        );
      }
    }

    return {
      claimed: claimed.length,
      dispatched,
      deferred,
      claimLost,
    };
  }
}
