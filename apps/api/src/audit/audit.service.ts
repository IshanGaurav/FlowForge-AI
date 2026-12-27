import { Inject, Injectable } from '@nestjs/common';
import type { ListAuditEventsQuery, ListAuditEventsResponse } from '@flowforge/contracts';
import type { Prisma, PrismaClient } from '@flowforge/database';
import { DatabaseService } from '../infrastructure/database/database.service';

type DbClient = PrismaClient | Prisma.TransactionClient;

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|pwd|secret|token|csrf|cookie|authorization|apikey|api_key|credential|ciphertext)/i;

function sanitizeMetadata(raw: Record<string, unknown> | undefined): Prisma.InputJsonObject {
  if (!raw) {
    return {};
  }

  const sanitized: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      value === null
    ) {
      sanitized[key] = typeof value === 'string' ? value.slice(0, 240) : value;
    } else if (Array.isArray(value)) {
      sanitized[key] = value
        .slice(0, 25)
        .filter(
          (item): item is string | number | boolean =>
            typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
        );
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
            ? (row.metadata as Record<string, unknown>)
            : {},
        createdAt: row.createdAt.toISOString(),
      })),
      pagination: { nextCursor, hasMore, limit: query.limit },
    };
  }
}
