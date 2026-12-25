import { Injectable } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@flowforge/database';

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
}
