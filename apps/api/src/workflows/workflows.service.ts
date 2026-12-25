import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  DEFAULT_STARTER_WORKFLOW_DEFINITION,
  WORKFLOW_MAX_DEFINITION_BYTES,
  type CreateWorkflowRequest,
  type GraphValidationSummary,
  type ListWorkflowsQuery,
  type PaginationMeta,
  type PublishWorkflowRequest,
  type PublishWorkflowResponse,
  type UpdateWorkflowRequest,
  type WorkflowDetail,
  type WorkflowSummary,
  type WorkflowVersionSummary,
} from '@flowforge/contracts';
import type { Prisma } from '@flowforge/database';
import { computeWorkflowDigest, validateWorkflowGraph } from '@flowforge/engine';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../infrastructure/database/database.service';

interface WorkflowRowWithActiveVersion {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  draftDefinition: Prisma.JsonValue;
  draftRevision: number;
  activeVersionId: string | null;
  archivedAt: Date | null;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
  activeVersion: { version: number } | null;
}

function toSummary(row: WorkflowRowWithActiveVersion): WorkflowSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description,
    draftRevision: row.draftRevision,
    activeVersionId: row.activeVersionId,
    activeVersionNumber: row.activeVersion?.version ?? null,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toDetail(row: WorkflowRowWithActiveVersion): WorkflowDetail {
  return {
    ...toSummary(row),
    draftDefinition: row.draftDefinition,
    createdByUserId: row.createdByUserId,
  };
}

function assertDefinitionPayloadBounded(raw: unknown): void {
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(raw ?? null), 'utf8');
  } catch {
    throw new UnprocessableEntityException('Draft definition must be valid JSON.');
  }
  if (bytes > WORKFLOW_MAX_DEFINITION_BYTES) {
    throw new UnprocessableEntityException(
      `Draft definition exceeds maximum allowed size (${WORKFLOW_MAX_DEFINITION_BYTES} bytes).`,
    );
  }
}

@Injectable()
export class WorkflowsService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  async list(
    workspaceId: string,
    query: ListWorkflowsQuery,
  ): Promise<{ workflows: WorkflowSummary[]; pagination: PaginationMeta }> {
    const where: Prisma.WorkflowWhereInput = {
      workspaceId,
      ...(query.includeArchived ? {} : { archivedAt: null }),
      ...(query.search
        ? {
            name: {
              contains: query.search,
              mode: 'insensitive',
            },
          }
        : {}),
    };

    const rows = await this.database.getClient().workflow.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: {
        activeVersion: {
          select: { version: true },
        },
      },
    });

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const nextCursor = hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null;

    return {
      workflows: pageRows.map(toSummary),
      pagination: {
        nextCursor,
        hasMore,
        limit: query.limit,
      },
    };
  }

  async create(
    workspaceId: string,
    actorUserId: string,
    input: CreateWorkflowRequest,
  ): Promise<WorkflowDetail> {
    const draft = input.draftDefinition ?? DEFAULT_STARTER_WORKFLOW_DEFINITION;
    assertDefinitionPayloadBounded(draft);

    return this.database.getClient().$transaction(async (tx) => {
      const created = await tx.workflow.create({
        data: {
          workspaceId,
          name: input.name,
          description: input.description ?? null,
          draftDefinition: draft as unknown as Prisma.InputJsonValue,
          draftRevision: 1,
          createdByUserId: actorUserId,
        },
        include: {
          activeVersion: { select: { version: true } },
        },
      });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'workflow.created',
        resourceType: 'workflow',
        resourceId: created.id,
        metadata: { name: created.name, draftRevision: created.draftRevision },
      });

      return toDetail(created);
    });
  }

  async getById(workspaceId: string, workflowId: string): Promise<WorkflowDetail> {
    const row = await this.database.getClient().workflow.findFirst({
      where: {
        id: workflowId,
        workspaceId,
      },
      include: {
        activeVersion: { select: { version: true } },
      },
    });

    if (!row) {
      throw new NotFoundException('Workflow not found.');
    }

    return toDetail(row);
  }

  async update(
    workspaceId: string,
    workflowId: string,
    actorUserId: string,
    input: UpdateWorkflowRequest,
  ): Promise<WorkflowDetail> {
    if (input.draftDefinition !== undefined) {
      assertDefinitionPayloadBounded(input.draftDefinition);
    }

    return this.database.getClient().$transaction(async (tx) => {
      const existing = await tx.workflow.findFirst({
        where: { id: workflowId, workspaceId },
        select: { id: true, draftRevision: true, archivedAt: true },
      });

      if (!existing) {
        throw new NotFoundException('Workflow not found.');
      }

      if (existing.archivedAt !== null) {
        throw new ConflictException('Archived workflows cannot be modified.');
      }

      // Atomic optimistic concurrency update conditioned on workspace, id, non-archived, and revision.
      const updateResult = await tx.workflow.updateMany({
        where: {
          id: workflowId,
          workspaceId,
          archivedAt: null,
          draftRevision: input.expectedDraftRevision,
        },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.draftDefinition !== undefined
            ? { draftDefinition: input.draftDefinition as Prisma.InputJsonValue }
            : {}),
          draftRevision: { increment: 1 },
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException(
          'Workflow draft revision conflict. Reload the latest draft before saving.',
        );
      }

      const updated = await tx.workflow.findFirstOrThrow({
        where: { id: workflowId, workspaceId },
        include: { activeVersion: { select: { version: true } } },
      });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'workflow.updated',
        resourceType: 'workflow',
        resourceId: workflowId,
        metadata: {
          previousRevision: input.expectedDraftRevision,
          newRevision: updated.draftRevision,
        },
      });

      return toDetail(updated);
    });
  }

  async archive(
    workspaceId: string,
    workflowId: string,
    actorUserId: string,
  ): Promise<WorkflowDetail> {
    return this.database.getClient().$transaction(async (tx) => {
      const existing = await tx.workflow.findFirst({
        where: { id: workflowId, workspaceId },
        select: { id: true, name: true, archivedAt: true },
      });

      if (!existing) {
        throw new NotFoundException('Workflow not found.');
      }

      if (existing.archivedAt === null) {
        await tx.workflow.update({
          where: { id: existing.id },
          data: { archivedAt: new Date() },
        });

        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'workflow.archived',
          resourceType: 'workflow',
          resourceId: workflowId,
          metadata: { name: existing.name },
        });
      }

      const archived = await tx.workflow.findFirstOrThrow({
        where: { id: workflowId, workspaceId },
        include: { activeVersion: { select: { version: true } } },
      });

      return toDetail(archived);
    });
  }

  async duplicate(
    workspaceId: string,
    workflowId: string,
    actorUserId: string,
  ): Promise<WorkflowDetail> {
    return this.database.getClient().$transaction(async (tx) => {
      const source = await tx.workflow.findFirst({
        where: { id: workflowId, workspaceId },
        select: { id: true, name: true, description: true, draftDefinition: true },
      });

      if (!source) {
        throw new NotFoundException('Workflow not found.');
      }

      const copyName = `${source.name.slice(0, 113)} (Copy)`;
      const created = await tx.workflow.create({
        data: {
          workspaceId,
          name: copyName,
          description: source.description,
          draftDefinition: source.draftDefinition as Prisma.InputJsonValue,
          draftRevision: 1,
          createdByUserId: actorUserId,
        },
        include: {
          activeVersion: { select: { version: true } },
        },
      });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'workflow.duplicated',
        resourceType: 'workflow',
        resourceId: created.id,
        metadata: { sourceWorkflowId: source.id, name: created.name },
      });

      return toDetail(created);
    });
  }

  async validate(
    workspaceId: string,
    workflowId: string,
    overrideDefinition?: unknown,
  ): Promise<GraphValidationSummary> {
    const workflow = await this.database.getClient().workflow.findFirst({
      where: { id: workflowId, workspaceId },
      select: { id: true, draftDefinition: true },
    });

    if (!workflow) {
      throw new NotFoundException('Workflow not found.');
    }

    const target = overrideDefinition !== undefined ? overrideDefinition : workflow.draftDefinition;
    return validateWorkflowGraph(target);
  }

  async publish(
    workspaceId: string,
    workflowId: string,
    actorUserId: string,
    input: PublishWorkflowRequest,
  ): Promise<PublishWorkflowResponse> {
    return this.database.getClient().$transaction(async (tx) => {
      // Lock the workflow row to serialize concurrent publish attempts and version numbering.
      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "workflows"
        WHERE id = ${workflowId}::uuid AND workspace_id = ${workspaceId}::uuid
        FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new NotFoundException('Workflow not found.');
      }

      const workflow = await tx.workflow.findFirstOrThrow({
        where: { id: workflowId, workspaceId },
        select: {
          id: true,
          workspaceId: true,
          name: true,
          draftDefinition: true,
          draftRevision: true,
          archivedAt: true,
        },
      });

      if (workflow.archivedAt !== null) {
        throw new ConflictException('Archived workflows cannot be published.');
      }

      if (workflow.draftRevision !== input.expectedDraftRevision) {
        throw new ConflictException(
          'Workflow draft revision changed before publication. Reload and validate the latest revision.',
        );
      }

      const validation = validateWorkflowGraph(workflow.draftDefinition);
      if (!validation.valid) {
        throw new UnprocessableEntityException({
          message: 'Workflow draft failed validation and cannot be published.',
          details: validation.errors.map((err) => ({
            field: err.nodeId ?? (err.edge ? `${err.edge.from}->${err.edge.to}` : undefined),
            issue: `[${err.code}] ${err.message}`,
          })),
        });
      }

      const latest = await tx.workflowVersion.findFirst({
        where: { workspaceId, workflowId },
        orderBy: { version: 'desc' },
        select: { version: true },
      });

      const nextVersion = (latest?.version ?? 0) + 1;
      const digest = computeWorkflowDigest(workflow.draftDefinition);

      const createdVersion = await tx.workflowVersion.create({
        data: {
          workspaceId,
          workflowId,
          version: nextVersion,
          definition: workflow.draftDefinition as Prisma.InputJsonValue,
          digest,
          publishedByUserId: actorUserId,
        },
      });

      const updatedWorkflow = await tx.workflow.update({
        where: { id: workflowId },
        data: { activeVersionId: createdVersion.id },
        include: { activeVersion: { select: { version: true } } },
      });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'workflow.published',
        resourceType: 'workflow_version',
        resourceId: createdVersion.id,
        metadata: {
          workflowId,
          version: createdVersion.version,
          digest: createdVersion.digest,
          draftRevision: workflow.draftRevision,
        },
      });

      return {
        version: {
          id: createdVersion.id,
          workspaceId: createdVersion.workspaceId,
          workflowId: createdVersion.workflowId,
          version: createdVersion.version,
          digest: createdVersion.digest,
          publishedByUserId: createdVersion.publishedByUserId,
          publishedAt: createdVersion.publishedAt.toISOString(),
          definition: createdVersion.definition,
        },
        validation,
        workflow: toDetail(updatedWorkflow),
      };
    });
  }

  async listVersions(
    workspaceId: string,
    workflowId: string,
  ): Promise<{ versions: WorkflowVersionSummary[] }> {
    const workflow = await this.database.getClient().workflow.findFirst({
      where: { id: workflowId, workspaceId },
      select: { id: true },
    });

    if (!workflow) {
      throw new NotFoundException('Workflow not found.');
    }

    const rows = await this.database.getClient().workflowVersion.findMany({
      where: { workspaceId, workflowId },
      orderBy: { version: 'desc' },
      take: 100,
    });

    return {
      versions: rows.map((row) => ({
        id: row.id,
        workspaceId: row.workspaceId,
        workflowId: row.workflowId,
        version: row.version,
        digest: row.digest,
        publishedByUserId: row.publishedByUserId,
        publishedAt: row.publishedAt.toISOString(),
        definition: row.definition,
      })),
    };
  }
}
