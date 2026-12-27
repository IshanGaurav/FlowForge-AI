import type { Prisma } from './generated/prisma/client';

export const MAX_EVENT_PAYLOAD_BYTES = 16_384;

export interface ExecutionEventDraft {
  readonly type: string;
  readonly payload?: Record<string, unknown>;
}

/**
 * Acquires a PostgreSQL transaction-scoped advisory lock for workspace node claims.
 * Serializes active-node counting and claim commits across independent worker processes
 * and across distinct workflow runs within the same workspace.
 *
 * Canonical lock order (deadlock-free):
 *   1. `lockWorkspaceClaimSlot(tx, workspaceId)` (claim transactions ONLY)
 *   2. `lockWorkflowRunForUpdate(tx, workspaceId, runId)`
 */
export async function lockWorkspaceClaimSlot(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended('ff:ws_claim:' || ${workspaceId}, 0))
  `;
}

/**
 * Acquires the global AI quota advisory lock.
 *
 * Canonical lock order for AI quota reservation transactions (deadlock-free):
 *   1. `lockGlobalAiQuota(tx)`
 *   2. `lockWorkspaceAiQuota(tx, workspaceId)`
 */
export async function lockGlobalAiQuota(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended('ff:ai_quota:global', 0))
  `;
}

/**
 * Acquires the workspace-scoped AI quota advisory lock.
 * Always acquire AFTER `lockGlobalAiQuota(tx)`.
 */
export async function lockWorkspaceAiQuota(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended('ff:ai_quota:ws:' || ${workspaceId}, 0))
  `;
}

/**
 * Canonical lock-acquisition helper for all Phase 4 execution state transitions.
 *
 * Deadlock-avoidance invariant:
 *   Every transaction mutating `workflow_runs`, `node_runs`, `edge_runs`,
 *   `node_attempts`, `outbox`, or `execution_events` for a run MUST lock the
 *   parent `workflow_runs` row FIRST via `FOR UPDATE`.
 *
 * Returns `true` if the row exists within the workspace and is now locked,
 * or `false` if not found.
 */
export async function lockWorkflowRunForUpdate(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  runId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "workflow_runs"
    WHERE "id" = ${runId}::uuid
      AND "workspace_id" = ${workspaceId}::uuid
    FOR UPDATE
  `;
  return rows.length === 1;
}

/**
 * Reads authoritative database time (`NOW()`) inside a transaction so lease
 * expiry, claim expiry, and retry deadlines never depend on skewed worker clocks.
 */
export async function getDbNow(tx: Prisma.TransactionClient): Promise<Date> {
  const rows = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS "now"`;
  const now = rows[0]?.now;
  return now instanceof Date ? now : new Date();
}

function sanitizeEventPayload(raw: Record<string, unknown> | undefined): Prisma.InputJsonObject {
  if (!raw) {
    return {};
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { truncated: true, reason: 'unserializable_payload' };
  }

  if (Buffer.byteLength(serialized, 'utf8') <= MAX_EVENT_PAYLOAD_BYTES) {
    return JSON.parse(serialized) as Prisma.InputJsonObject;
  }

  return {
    truncated: true,
    reason: 'payload_exceeded_limit',
    originalBytes: Buffer.byteLength(serialized, 'utf8'),
  };
}

/**
 * Appends durable, ordered execution events for a run.
 * Caller MUST hold the `workflow_runs` row lock (`lockWorkflowRunForUpdate`).
 */
export async function appendExecutionEvents(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  runId: string,
  events: readonly ExecutionEventDraft[],
): Promise<void> {
  if (events.length === 0) {
    return;
  }

  const rows = await tx.$queryRaw<Array<{ max_seq: number }>>`
    SELECT COALESCE(MAX("seq"), 0)::int AS "max_seq"
    FROM "execution_events"
    WHERE "run_id" = ${runId}::uuid
  `;
  let nextSeq = (rows[0]?.max_seq ?? 0) + 1;

  await tx.executionEvent.createMany({
    data: events.map((event) => {
      const seq = nextSeq;
      nextSeq += 1;
      return {
        workspaceId,
        runId,
        seq,
        type: event.type.slice(0, 64),
        payload: sanitizeEventPayload(event.payload),
      };
    }),
  });
}

/**
 * Truncates and sanitizes an error message before persisting to DB columns.
 */
export function sanitizeErrorMessage(message: unknown, maxLength = 512): string {
  const raw =
    typeof message === 'string'
      ? message
      : message instanceof Error
        ? message.message
        : 'Execution error';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) {
    return 'Execution error';
  }
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 3)}...` : collapsed;
}
