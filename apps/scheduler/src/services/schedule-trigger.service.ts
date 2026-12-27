import {
  ScheduleTriggerConfigSchema,
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
} from '@flowforge/contracts';
import { createWorkflowRunInTx, getDbNow, type PrismaClient } from '@flowforge/database';
import {
  buildScheduleOccurrenceKey,
  collectDueUtcOccurrences,
  initializeRunGraph,
  validateWorkflowGraph,
} from '@flowforge/engine';
import {
  getActiveTraceContext,
  sanitizeErrorMessage,
  withSpan,
  type FlowForgeMetrics,
  type Logger,
} from '@flowforge/telemetry';

export interface ScheduleTriggerServiceOptions {
  readonly prisma: PrismaClient;
  readonly logger: Logger;
  readonly metrics?: FlowForgeMetrics;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * Durable UTC Cron Schedule Trigger service.
 *
 * Reliability guarantees:
 * 1. Claims due triggers using PostgreSQL `FOR UPDATE SKIP LOCKED` inside short transactions.
 * 2. Computes bounded missed-occurrence catch-up in UTC and records `skippedCount`.
 * 3. Deduplicates every run via unique `(workspace_id, trigger_id, trigger_occurrence_key)`.
 * 4. Always executes the explicitly bound immutable `workflowVersionId`.
 * 5. Auto-disables triggers belonging to archived workflows.
 */
export class ScheduleTriggerService {
  private readonly prisma: PrismaClient;
  private readonly logger: Logger;
  private readonly metrics?: FlowForgeMetrics;

  constructor(options: ScheduleTriggerServiceOptions) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.metrics = options.metrics;
  }

  async processDueSchedules(batchSize = 20): Promise<{
    processedTriggers: number;
    createdRuns: number;
    skippedOccurrences: number;
  }> {
    const candidates = await this.prisma.$queryRaw<Array<{ id: string; workspace_id: string }>>`
      SELECT "id", "workspace_id"
      FROM "triggers"
      WHERE "enabled" = true
        AND "type" = 'SCHEDULE'::"TriggerKind"
        AND "next_due_at" IS NOT NULL
        AND "next_due_at" <= NOW()
      ORDER BY "next_due_at" ASC
      LIMIT ${batchSize}
    `;

    let processedTriggers = 0;
    let createdRuns = 0;
    let skippedOccurrences = 0;

    for (const candidate of candidates) {
      try {
        const result = await this.prisma.$transaction(async (tx) => {
          const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id"
            FROM "triggers"
            WHERE "id" = ${candidate.id}::uuid
              AND "workspace_id" = ${candidate.workspace_id}::uuid
              AND "enabled" = true
              AND "type" = 'SCHEDULE'::"TriggerKind"
              AND "next_due_at" IS NOT NULL
              AND "next_due_at" <= NOW()
            FOR UPDATE SKIP LOCKED
          `;
          if (lockedRows.length === 0) {
            return { processed: false, created: 0, skipped: 0 };
          }

          const now = await getDbNow(tx);
          const trigger = await tx.trigger.findUnique({
            where: { id: candidate.id },
            include: {
              workflow: { select: { id: true, archivedAt: true } },
              workflowVersion: { select: { id: true, version: true, definition: true } },
            },
          });
          if (!trigger || !trigger.enabled || !trigger.nextDueAt || trigger.nextDueAt > now) {
            return { processed: false, created: 0, skipped: 0 };
          }

          if (trigger.workflow.archivedAt !== null) {
            await tx.trigger.update({
              where: { id: trigger.id },
              data: { enabled: false },
            });
            this.logger.info(
              {
                event: 'schedule_trigger_auto_disabled',
                triggerId: trigger.id,
                workflowId: trigger.workflowId,
                reason: 'workflow_archived',
              },
              'Disabled schedule trigger because workflow is archived',
            );
            return { processed: true, created: 0, skipped: 0 };
          }

          const cfgParsed = ScheduleTriggerConfigSchema.safeParse(trigger.config);
          if (!cfgParsed.success) {
            await tx.trigger.update({
              where: { id: trigger.id },
              data: { enabled: false },
            });
            this.logger.warn(
              { event: 'schedule_trigger_invalid_config', triggerId: trigger.id },
              'Disabled schedule trigger due to invalid cron config',
            );
            return { processed: true, created: 0, skipped: 0 };
          }

          const defParsed = WorkflowDefinitionSchema.safeParse(trigger.workflowVersion.definition);
          if (
            !defParsed.success ||
            !validateWorkflowGraph(defParsed.data as WorkflowDefinition).valid
          ) {
            await tx.trigger.update({
              where: { id: trigger.id },
              data: { enabled: false },
            });
            return { processed: true, created: 0, skipped: 0 };
          }

          const graphInit = initializeRunGraph(defParsed.data as WorkflowDefinition);
          const {
            toRun: due,
            nextDueAt: nextFutureDueAt,
            skippedCount,
          } = collectDueUtcOccurrences({
            expression: cfgParsed.data.cron,
            firstDueAt: trigger.nextDueAt,
            now,
            maxCatchUp: cfgParsed.data.maxCatchUp,
          });

          let createdForTrigger = 0;
          for (const occDate of due) {
            const occurrenceKey = buildScheduleOccurrenceKey(trigger.id, occDate);
            const existing = await tx.workflowRun.findFirst({
              where: {
                workspaceId: trigger.workspaceId,
                triggerId: trigger.id,
                triggerOccurrenceKey: occurrenceKey,
              },
              select: { id: true },
            });
            if (existing) {
              continue;
            }

            try {
              await withSpan(
                'scheduler.schedule_trigger',
                {
                  tracerName: '@flowforge/scheduler',
                  attributes: { 'flowforge.trigger.type': 'SCHEDULE' },
                },
                async () => {
                  const activeTrace = getActiveTraceContext();
                  await createWorkflowRunInTx(tx, {
                    workspaceId: trigger.workspaceId,
                    workflowId: trigger.workflowId,
                    workflowVersionId: trigger.workflowVersion.id,
                    workflowVersionNumber: trigger.workflowVersion.version,
                    triggerType: 'SCHEDULE',
                    triggerId: trigger.id,
                    triggerOccurrenceKey: occurrenceKey,
                    actorType: 'SYSTEM_SCHEDULE',
                    input: {
                      ...cfgParsed.data.defaultInput,
                      scheduledFor: occDate.toISOString(),
                      triggerId: trigger.id,
                    },
                    triggerNodeId: graphInit.triggerNodeId,
                    nodes: graphInit.nodes,
                    edges: graphInit.edges,
                    traceId: activeTrace?.traceId ?? null,
                    traceparent: activeTrace?.traceparent ?? null,
                    eventExtra: {
                      scheduledFor: occDate.toISOString(),
                      skippedCatchUpCount: skippedCount,
                    },
                  });
                },
              );
              createdForTrigger += 1;
              this.metrics?.workflowRunsStartedTotal.labels('SCHEDULE').inc();
            } catch (err) {
              if (!isUniqueConstraintError(err)) {
                throw err;
              }
            }
          }

          await tx.trigger.update({
            where: { id: trigger.id },
            data: {
              nextDueAt: nextFutureDueAt,
              lastTriggeredAt: due.length > 0 ? now : trigger.lastTriggeredAt,
              skippedCount: { increment: skippedCount },
            },
          });

          return { processed: true, created: createdForTrigger, skipped: skippedCount };
        });

        if (result.processed) {
          processedTriggers += 1;
          createdRuns += result.created;
          skippedOccurrences += result.skipped;
        }
      } catch (error) {
        this.logger.warn(
          {
            event: 'schedule_trigger_error',
            triggerId: candidate.id,
            errorMessage: sanitizeErrorMessage(error),
          },
          'Failed processing due schedule trigger',
        );
      }
    }

    return { processedTriggers, createdRuns, skippedOccurrences };
  }
}
