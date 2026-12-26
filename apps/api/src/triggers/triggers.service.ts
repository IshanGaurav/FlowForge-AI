import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  GitHubWebhookTriggerConfigSchema,
  ScheduleTriggerConfigSchema,
  WorkflowDefinitionSchema,
  hasWorkspacePermission,
  type CreateTriggerRequest,
  type MembershipRole,
  type TriggerSummary,
  type UpdateTriggerRequest,
  type WebhookDeliverySummary,
} from '@flowforge/contracts';
import { Prisma } from '@flowforge/database';
import {
  CronValidationError,
  computeNextUtcOccurrence,
  validateCronExpression,
} from '@flowforge/engine';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../infrastructure/database/database.service';

interface TriggerRowWithRelations {
  id: string;
  workspaceId: string;
  workflowId: string;
  workflowVersionId: string;
  type: 'MANUAL' | 'WEBHOOK' | 'SCHEDULE';
  name: string;
  enabled: boolean;
  config: Prisma.JsonValue;
  credentialId: string | null;
  timeZone: string;
  nextDueAt: Date | null;
  lastTriggeredAt: Date | null;
  skippedCount: number;
  createdAt: Date;
  updatedAt: Date;
  workflowVersion: { version: number };
  credential: { label: string } | null;
}

function toSummary(row: TriggerRowWithRelations): TriggerSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    workflowId: row.workflowId,
    workflowVersionId: row.workflowVersionId,
    workflowVersionNumber: row.workflowVersion.version,
    type: row.type,
    name: row.name,
    enabled: row.enabled,
    config:
      row.config !== null && typeof row.config === 'object' && !Array.isArray(row.config)
        ? (row.config as Record<string, unknown>)
        : {},
    credentialId: row.credentialId,
    credentialLabel: row.credential?.label ?? null,
    webhookEndpointPath:
      row.type === 'WEBHOOK' && row.credentialId
        ? `/api/v1/webhooks/github/${row.credentialId}`
        : null,
    timeZone: row.timeZone,
    nextDueAt: row.nextDueAt ? row.nextDueAt.toISOString() : null,
    lastTriggeredAt: row.lastTriggeredAt ? row.lastTriggeredAt.toISOString() : null,
    skippedCount: row.skippedCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class TriggersService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  private async assertWritePermissionInTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    actorUserId: string,
  ): Promise<void> {
    const membership = await tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId: actorUserId } },
      select: { role: true },
    });
    if (
      !membership ||
      !hasWorkspacePermission(membership.role as MembershipRole, 'workflows:write')
    ) {
      throw new ForbiddenException('You no longer have permission to manage triggers.');
    }
  }

  private validateTriggerConfigAndNextDue(
    type: 'WEBHOOK' | 'SCHEDULE',
    rawConfig: Record<string, unknown>,
    enabled: boolean,
  ): { config: Record<string, unknown>; nextDueAt: Date | null } {
    if (type === 'WEBHOOK') {
      const parsed = GitHubWebhookTriggerConfigSchema.safeParse(rawConfig);
      if (!parsed.success) {
        throw new UnprocessableEntityException({
          message: 'Invalid GitHub webhook trigger configuration.',
          details: parsed.error.issues.map((i) => ({
            field: i.path.join('.') || 'config',
            issue: i.message,
          })),
        });
      }
      return { config: parsed.data as Record<string, unknown>, nextDueAt: null };
    }

    const parsed = ScheduleTriggerConfigSchema.safeParse(rawConfig);
    if (!parsed.success) {
      throw new UnprocessableEntityException({
        message: 'Invalid schedule trigger configuration.',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.') || 'config',
          issue: i.message,
        })),
      });
    }

    let normalizedCron: string;
    try {
      normalizedCron = validateCronExpression(parsed.data.cron);
    } catch (error) {
      throw new UnprocessableEntityException(
        error instanceof CronValidationError ? error.message : 'Invalid cron expression.',
      );
    }

    const nextDueAt = enabled ? computeNextUtcOccurrence(normalizedCron, new Date()) : null;
    return {
      config: { ...parsed.data, cron: normalizedCron },
      nextDueAt,
    };
  }

  private assertVersionSupportsTriggerType(
    definition: unknown,
    triggerType: 'WEBHOOK' | 'SCHEDULE',
  ): void {
    const parsed = WorkflowDefinitionSchema.safeParse(definition);
    if (!parsed.success) {
      throw new UnprocessableEntityException('Published workflow version definition is invalid.');
    }
    const expectedNodeType = triggerType === 'WEBHOOK' ? 'webhookTrigger' : 'scheduleTrigger';
    const hasMatch = parsed.data.nodes.some((n) => n.type === expectedNodeType);
    if (!hasMatch) {
      throw new UnprocessableEntityException(
        `Pinned workflow version must contain a "${expectedNodeType}" node to bind a ${triggerType} trigger.`,
      );
    }
  }

  async listForWorkflow(
    workspaceId: string,
    workflowId: string,
  ): Promise<{ triggers: TriggerSummary[] }> {
    const wf = await this.database.getClient().workflow.findFirst({
      where: { id: workflowId, workspaceId },
      select: { id: true },
    });
    if (!wf) {
      throw new NotFoundException('Workflow not found.');
    }

    const rows = await this.database.getClient().trigger.findMany({
      where: { workspaceId, workflowId },
      include: {
        workflowVersion: { select: { version: true } },
        credential: { select: { label: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return { triggers: rows.map(toSummary) };
  }

  async create(
    workspaceId: string,
    workflowId: string,
    actorUserId: string,
    input: CreateTriggerRequest,
  ): Promise<TriggerSummary> {
    const validated = this.validateTriggerConfigAndNextDue(input.type, input.config, input.enabled);

    const created = await this.database.getClient().$transaction(async (tx) => {
      await this.assertWritePermissionInTx(tx, workspaceId, actorUserId);

      const wf = await tx.workflow.findFirst({
        where: { id: workflowId, workspaceId },
        select: { id: true, archivedAt: true },
      });
      if (!wf) throw new NotFoundException('Workflow not found.');
      if (wf.archivedAt !== null) {
        throw new ConflictException('Cannot attach triggers to an archived workflow.');
      }

      const version = await tx.workflowVersion.findFirst({
        where: { id: input.workflowVersionId, workspaceId, workflowId },
        select: { id: true, version: true, definition: true },
      });
      if (!version) {
        throw new UnprocessableEntityException('Published workflow version not found.');
      }
      this.assertVersionSupportsTriggerType(version.definition, input.type);

      let credentialId: string | null = input.credentialId ?? null;
      if (input.type === 'WEBHOOK') {
        if (!credentialId) {
          throw new UnprocessableEntityException(
            'GitHub webhook triggers require a GITHUB_WEBHOOK_SECRET credentialId.',
          );
        }
        const cred = await tx.credential.findFirst({
          where: { id: credentialId, workspaceId },
          select: { id: true, type: true, revokedAt: true },
        });
        if (!cred) {
          throw new UnprocessableEntityException(
            'Webhook secret credential not found in workspace.',
          );
        }
        if (cred.revokedAt !== null) {
          throw new ConflictException('Cannot bind a trigger to a revoked credential.');
        }
        if (cred.type !== 'GITHUB_WEBHOOK_SECRET') {
          throw new UnprocessableEntityException(
            `Credential must be of type GITHUB_WEBHOOK_SECRET (got ${cred.type}).`,
          );
        }
      } else {
        credentialId = null;
      }

      const row = await tx.trigger.create({
        data: {
          workspaceId,
          workflowId,
          workflowVersionId: version.id,
          type: input.type,
          name: input.name,
          enabled: input.enabled,
          config: validated.config as Prisma.InputJsonValue,
          credentialId,
          timeZone: 'UTC',
          nextDueAt: validated.nextDueAt,
        },
        include: {
          workflowVersion: { select: { version: true } },
          credential: { select: { label: true } },
        },
      });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'trigger.created',
        resourceType: 'trigger',
        resourceId: row.id,
        metadata: {
          workflowId,
          workflowVersionId: version.id,
          workflowVersionNumber: version.version,
          type: row.type,
          enabled: row.enabled,
        },
      });

      return row;
    });

    return toSummary(created);
  }

  async update(
    workspaceId: string,
    workflowId: string,
    triggerId: string,
    actorUserId: string,
    input: UpdateTriggerRequest,
  ): Promise<TriggerSummary> {
    const updated = await this.database.getClient().$transaction(async (tx) => {
      await this.assertWritePermissionInTx(tx, workspaceId, actorUserId);

      const existing = await tx.trigger.findFirst({
        where: { id: triggerId, workspaceId, workflowId },
      });
      if (!existing) throw new NotFoundException('Trigger not found.');

      const wf = await tx.workflow.findFirst({
        where: { id: workflowId, workspaceId },
        select: { archivedAt: true },
      });
      if (wf?.archivedAt !== null && input.enabled === true) {
        throw new ConflictException('Cannot enable a trigger on an archived workflow.');
      }

      const nextEnabled = input.enabled ?? existing.enabled;
      const nextVersionId = input.workflowVersionId ?? existing.workflowVersionId;

      if (input.workflowVersionId !== undefined) {
        const version = await tx.workflowVersion.findFirst({
          where: { id: nextVersionId, workspaceId, workflowId },
          select: { id: true, definition: true },
        });
        if (!version) {
          throw new UnprocessableEntityException('Target published workflow version not found.');
        }
        this.assertVersionSupportsTriggerType(
          version.definition,
          existing.type === 'WEBHOOK' ? 'WEBHOOK' : 'SCHEDULE',
        );
      }

      let nextCredentialId = existing.credentialId;
      if (existing.type === 'WEBHOOK' && input.credentialId !== undefined) {
        if (!input.credentialId) {
          throw new UnprocessableEntityException('Webhook trigger requires a valid credentialId.');
        }
        const cred = await tx.credential.findFirst({
          where: { id: input.credentialId, workspaceId },
          select: { id: true, type: true, revokedAt: true },
        });
        if (!cred || cred.type !== 'GITHUB_WEBHOOK_SECRET') {
          throw new UnprocessableEntityException('Incompatible webhook secret credential.');
        }
        if (cred.revokedAt !== null) {
          throw new ConflictException('Cannot bind a trigger to a revoked credential.');
        }
        nextCredentialId = cred.id;
      }

      const mergedConfig = (input.config ?? existing.config ?? {}) as Record<string, unknown>;
      const validated = this.validateTriggerConfigAndNextDue(
        existing.type === 'WEBHOOK' ? 'WEBHOOK' : 'SCHEDULE',
        mergedConfig,
        nextEnabled,
      );

      if (existing.type === 'WEBHOOK' && nextEnabled && nextCredentialId) {
        const cred = await tx.credential.findFirst({
          where: { id: nextCredentialId, workspaceId },
          select: { revokedAt: true },
        });
        if (!cred || cred.revokedAt !== null) {
          throw new ConflictException(
            'Cannot enable trigger while its webhook credential is revoked.',
          );
        }
      }

      const row = await tx.trigger.update({
        where: { id: existing.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          workflowVersionId: nextVersionId,
          enabled: nextEnabled,
          credentialId: nextCredentialId,
          config: validated.config as Prisma.InputJsonValue,
          nextDueAt:
            existing.type === 'SCHEDULE'
              ? input.config !== undefined || (input.enabled === true && !existing.enabled)
                ? validated.nextDueAt
                : nextEnabled
                  ? (existing.nextDueAt ?? validated.nextDueAt)
                  : null
              : null,
        },
        include: {
          workflowVersion: { select: { version: true } },
          credential: { select: { label: true } },
        },
      });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action:
          input.workflowVersionId !== undefined &&
          input.workflowVersionId !== existing.workflowVersionId
            ? 'trigger.rebound'
            : 'trigger.updated',
        resourceType: 'trigger',
        resourceId: row.id,
        metadata: {
          workflowId,
          workflowVersionId: row.workflowVersionId,
          enabled: row.enabled,
          type: row.type,
        },
      });

      return row;
    });

    return toSummary(updated);
  }

  async delete(
    workspaceId: string,
    workflowId: string,
    triggerId: string,
    actorUserId: string,
  ): Promise<{ ok: true }> {
    await this.database.getClient().$transaction(async (tx) => {
      await this.assertWritePermissionInTx(tx, workspaceId, actorUserId);

      const existing = await tx.trigger.findFirst({
        where: { id: triggerId, workspaceId, workflowId },
        select: { id: true, type: true },
      });
      if (!existing) throw new NotFoundException('Trigger not found.');

      // Preserve history if runs reference this trigger by disabling instead of deleting.
      const runCount = await tx.workflowRun.count({
        where: { workspaceId, triggerId: existing.id },
      });
      if (runCount > 0) {
        await tx.trigger.update({
          where: { id: existing.id },
          data: { enabled: false, nextDueAt: null },
        });
      } else {
        await tx.trigger.delete({ where: { id: existing.id } });
      }

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: runCount > 0 ? 'trigger.disabled' : 'trigger.deleted',
        resourceType: 'trigger',
        resourceId: existing.id,
        metadata: { workflowId, type: existing.type, preservedForRuns: runCount > 0 },
      });
    });

    return { ok: true };
  }

  async listDeliveries(
    workspaceId: string,
    triggerId: string,
  ): Promise<{ deliveries: WebhookDeliverySummary[] }> {
    const trigger = await this.database.getClient().trigger.findFirst({
      where: { id: triggerId, workspaceId },
      select: { id: true, credentialId: true },
    });
    if (!trigger) throw new NotFoundException('Trigger not found.');
    if (!trigger.credentialId) {
      return { deliveries: [] };
    }

    const rows = await this.database.getClient().webhookDelivery.findMany({
      where: { workspaceId, connectionId: trigger.credentialId },
      orderBy: { receivedAt: 'desc' },
      take: 30,
    });
    return {
      deliveries: rows.map((row) => ({
        id: row.id,
        workspaceId: row.workspaceId,
        source: row.source,
        connectionId: row.connectionId,
        externalDeliveryId: row.externalDeliveryId,
        eventName: row.eventName,
        eventAction: row.eventAction,
        repository: row.repository,
        installationId: row.installationId,
        payloadDigest: row.payloadDigest,
        status: row.status,
        errorCode: row.errorCode,
        receivedAt: row.receivedAt.toISOString(),
      })),
    };
  }
}
