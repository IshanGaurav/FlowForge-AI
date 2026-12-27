import { Inject, Injectable } from '@nestjs/common';
import type { ListAuditEventsQuery, ListAuditEventsResponse } from '@flowforge/contracts';
import type { Prisma, PrismaClient } from '@flowforge/database';
import { isSensitiveKey, redactSensitiveString, sanitizeLogValue } from '@flowforge/telemetry';
import { DatabaseService } from '../infrastructure/database/database.service';

type DbClient = PrismaClient | Prisma.TransactionClient;

function sanitizeJsonValue(value: unknown, depth = 0): Prisma.InputJsonValue | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    return redactSensitiveString(value, 240);
  }
  if (depth >= 4) {
    return '[TRUNCATED]';
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 25)
      .map((item) => sanitizeJsonValue(item, depth + 1))
      .filter((item): item is Prisma.InputJsonValue => item !== null);
  }
  if (typeof value === 'object') {
    const out: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        continue;
      }
      out[k] = sanitizeJsonValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

function sanitizeMetadata(raw: Record<string, unknown> | undefined): Prisma.InputJsonObject {
  if (!raw) {
    return {};
  }

  // First pass: recursive telemetry redaction (handles Error objects, URLs, nested secrets).
  const preSanitized = sanitizeLogValue(raw);
  if (!preSanitized || typeof preSanitized !== 'object' || Array.isArray(preSanitized)) {
    return {};
  }

  const sanitized: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [key, value] of Object.entries(preSanitized as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      continue;
    }
    const nextVal = sanitizeJsonValue(value, 0);
    if (nextVal !== undefined) {
      sanitized[key] = nextVal;
    }
  }
  return sanitized;
}

export interface RecordAuditEventInput {
  readonly workspaceId: string;
  readonly actorUserId: string | null;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly metadata?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async record(db: DbClient, input: RecordAuditEventInput): Promise<void> {
    await db.auditEvent.create({
      data: {
        workspaceId: input.workspaceId,
        actorUserId: input.actorUserId,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        metadata: sanitizeMetadata(input.metadata),
      },
    });
  }

  async listEvents(
    workspaceId: string,
    query: ListAuditEventsQuery,
  ): Promise<ListAuditEventsResponse> {
    const where: Prisma.AuditEventWhereInput = {
      workspaceId,
      ...(query.action ? { action: query.action } : {}),
      ...(query.resourceType ? { resourceType: query.resourceType } : {}),
      ...(query.actorUserId ? { actorUserId: query.actorUserId } : {}),
      ...(query.runId
        ? {
            metadata: {
              path: ['runId'],
              equals: query.runId,
            },
          }
        : {}),
    };

    const rows = await this.database.getClient().auditEvent.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: { actor: { select: { email: true } } },
    });

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const nextCursor = hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null;

    return {
      events: pageRows.map((row) => ({
        id: row.id,
        workspaceId: row.workspaceId,
        actorUserId: row.actorUserId,
        actorEmail: row.actor?.email ?? null,
        action: row.action,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        metadata:
          row.metadata !== null && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
            ? (sanitizeMetadata(row.metadata as Record<string, unknown>) as Record<string, unknown>)
            : {},
        createdAt: row.createdAt.toISOString(),
      })),
      pagination: { nextCursor, hasMore, limit: query.limit },
    };
  }
}
