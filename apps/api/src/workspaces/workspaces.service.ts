import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type AddMemberRequest,
  type CreateWorkspaceRequest,
  type UpdateMemberRoleRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceDashboardSummary,
  type WorkspaceDetail,
  type WorkspaceMember,
  type WorkflowRunSummary,
} from '@flowforge/contracts';
import { MembershipRole, Prisma } from '@flowforge/database';
import { AuditService } from '../audit/audit.service';
import { buildWorkspaceSlug } from '../auth/auth.service';
import { DatabaseService } from '../infrastructure/database/database.service';

@Injectable()
export class WorkspacesService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  /**
   * Locks the workspace row and re-verifies inside the transaction that the actor is
   * still an OWNER. Closes TOCTOU windows between guard evaluation and mutation commit.
   */
  private async assertActorIsOwnerInTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    actorUserId: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "workspaces" WHERE id = ${workspaceId}::uuid FOR UPDATE`;

    const actorMembership = await tx.membership.findUnique({
      where: {
        workspaceId_userId: { workspaceId, userId: actorUserId },
      },
      select: { role: true },
    });

    if (!actorMembership || actorMembership.role !== MembershipRole.OWNER) {
      throw new ForbiddenException('Access denied for this workspace.');
    }
  }

  async listForUser(userId: string): Promise<WorkspaceDetail[]> {
    const memberships = await this.database.getClient().membership.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      select: {
        role: true,
        workspace: {
          select: {
            id: true,
            name: true,
            slug: true,
            createdAt: true,
            updatedAt: true,
            _count: {
              select: {
                memberships: true,
                workflows: true,
              },
            },
          },
        },
      },
    });

    return memberships.map((m) => ({
      id: m.workspace.id,
      name: m.workspace.name,
      slug: m.workspace.slug,
      role: m.role,
      memberCount: m.workspace._count.memberships,
      workflowCount: m.workspace._count.workflows,
      createdAt: m.workspace.createdAt.toISOString(),
      updatedAt: m.workspace.updatedAt.toISOString(),
    }));
  }

  async createWorkspace(userId: string, input: CreateWorkspaceRequest): Promise<WorkspaceDetail> {
    const slug = input.slug ?? buildWorkspaceSlug(input.name);

    try {
      return await this.database.getClient().$transaction(async (tx) => {
        const workspace = await tx.workspace.create({
          data: {
            name: input.name,
            slug,
          },
          select: {
            id: true,
            name: true,
            slug: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        await tx.membership.create({
          data: {
            workspaceId: workspace.id,
            userId,
            role: MembershipRole.OWNER,
          },
        });

        await this.auditService.record(tx, {
          workspaceId: workspace.id,
          actorUserId: userId,
          action: 'workspace.created',
          resourceType: 'workspace',
          resourceId: workspace.id,
          metadata: { slug: workspace.slug },
        });

        return {
          id: workspace.id,
          name: workspace.name,
          slug: workspace.slug,
          role: MembershipRole.OWNER,
          memberCount: 1,
          workflowCount: 0,
          createdAt: workspace.createdAt.toISOString(),
          updatedAt: workspace.updatedAt.toISOString(),
        };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Workspace slug is already in use.');
      }
      throw error;
    }
  }

  async getWorkspace(workspaceId: string, role: MembershipRole): Promise<WorkspaceDetail> {
    const workspace = await this.database.getClient().workspace.findUnique({
      where: { id: workspaceId },
      select: {
        id: true,
        name: true,
        slug: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            memberships: true,
            workflows: true,
          },
        },
      },
    });

    if (!workspace) {
      throw new NotFoundException('Workspace not found.');
    }

    return {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      role,
      memberCount: workspace._count.memberships,
      workflowCount: workspace._count.workflows,
      createdAt: workspace.createdAt.toISOString(),
      updatedAt: workspace.updatedAt.toISOString(),
    };
  }

  async getDashboardSummary(workspaceId: string): Promise<WorkspaceDashboardSummary> {
    const db = this.database.getClient();
    const [
      workflowCount,
      publishedWorkflowCount,
      archivedWorkflowCount,
      memberCount,
      runGroups,
      recentRunRows,
    ] = await Promise.all([
      db.workflow.count({ where: { workspaceId, archivedAt: null } }),
      db.workflow.count({
        where: { workspaceId, archivedAt: null, activeVersionId: { not: null } },
      }),
      db.workflow.count({ where: { workspaceId, archivedAt: { not: null } } }),
      db.membership.count({ where: { workspaceId } }),
      db.workflowRun.groupBy({
        by: ['status'],
        where: { workspaceId },
        _count: { _all: true },
      }),
      db.workflowRun.findMany({
        where: { workspaceId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 5,
        include: {
          workflow: { select: { name: true } },
          workflowVersion: { select: { version: true } },
        },
      }),
    ]);

    let total = 0;
    let active = 0;
    let succeeded = 0;
    let failed = 0;
    let cancelled = 0;

    for (const g of runGroups) {
      const c = g._count._all;
      total += c;
      if (g.status === 'SUCCEEDED') {
        succeeded += c;
      } else if (g.status === 'FAILED' || g.status === 'NEEDS_REVIEW') {
        failed += c;
      } else if (g.status === 'CANCELLED') {
        cancelled += c;
      } else {
        active += c;
      }
    }

    const recentRuns: WorkflowRunSummary[] = recentRunRows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      workflowId: row.workflowId,
      workflowName: row.workflow.name,
      workflowVersionId: row.workflowVersionId,
      workflowVersionNumber: row.workflowVersion.version,
      initiatedByUserId: row.initiatedByUserId,
      triggerType: row.triggerType,
      status: row.status,
      idempotencyKey: row.idempotencyKey,
      parentRunId: row.parentRunId,
      stopReason: row.stopReason,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
      cancelRequestedAt: row.cancelRequestedAt ? row.cancelRequestedAt.toISOString() : null,
      startedAt: row.startedAt ? row.startedAt.toISOString() : null,
      completedAt: row.completedAt ? row.completedAt.toISOString() : null,
      durationMs:
        row.startedAt && row.completedAt
          ? Math.max(0, row.completedAt.getTime() - row.startedAt.getTime())
          : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));

    return {
      workspaceId,
      workflowCount,
      publishedWorkflowCount,
      archivedWorkflowCount,
      memberCount,
      runCounts: { total, active, succeeded, failed, cancelled },
      recentRuns,
    };
  }

  async updateWorkspace(
    workspaceId: string,
    actorUserId: string,
    role: MembershipRole,
    input: UpdateWorkspaceRequest,
  ): Promise<WorkspaceDetail> {
    try {
      return await this.database.getClient().$transaction(async (tx) => {
        await this.assertActorIsOwnerInTx(tx, workspaceId, actorUserId);

        const updated = await tx.workspace.update({
          where: { id: workspaceId },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.slug !== undefined ? { slug: input.slug } : {}),
          },
          select: {
            id: true,
            name: true,
            slug: true,
            createdAt: true,
            updatedAt: true,
            _count: {
              select: {
                memberships: true,
                workflows: true,
              },
            },
          },
        });

        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'workspace.updated',
          resourceType: 'workspace',
          resourceId: workspaceId,
          metadata: {
            ...(input.name !== undefined ? { nameChanged: true } : {}),
            ...(input.slug !== undefined ? { slug: updated.slug } : {}),
          },
        });

        return {
          id: updated.id,
          name: updated.name,
          slug: updated.slug,
          role,
          memberCount: updated._count.memberships,
          workflowCount: updated._count.workflows,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Workspace slug is already in use.');
      }
      throw error;
    }
  }

  async listMembers(workspaceId: string): Promise<WorkspaceMember[]> {
    const members = await this.database.getClient().membership.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: 'asc' }],
      select: {
        id: true,
        workspaceId: true,
        userId: true,
        role: true,
        createdAt: true,
        updatedAt: true,
        user: {
          select: {
            email: true,
          },
        },
      },
    });

    return members.map((member) => ({
      id: member.id,
      workspaceId: member.workspaceId,
      userId: member.userId,
      email: member.user.email,
      role: member.role,
      createdAt: member.createdAt.toISOString(),
      updatedAt: member.updatedAt.toISOString(),
    }));
  }

  async addMember(
    workspaceId: string,
    actorUserId: string,
    input: AddMemberRequest,
  ): Promise<WorkspaceMember> {
    const prisma = this.database.getClient();
    const targetUser = await prisma.user.findUnique({
      where: input.userId ? { id: input.userId } : { email: input.email },
      select: { id: true, email: true },
    });

    if (!targetUser) {
      throw new NotFoundException('Registered user account not found.');
    }

    try {
      return await prisma.$transaction(async (tx) => {
        await this.assertActorIsOwnerInTx(tx, workspaceId, actorUserId);

        const created = await tx.membership.create({
          data: {
            workspaceId,
            userId: targetUser.id,
            role: input.role,
          },
          select: {
            id: true,
            workspaceId: true,
            userId: true,
            role: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'membership.added',
          resourceType: 'membership',
          resourceId: created.id,
          metadata: { targetUserId: targetUser.id, role: created.role },
        });

        return {
          id: created.id,
          workspaceId: created.workspaceId,
          userId: created.userId,
          email: targetUser.email,
          role: created.role,
          createdAt: created.createdAt.toISOString(),
          updatedAt: created.updatedAt.toISOString(),
        };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('User is already a member of this workspace.');
      }
      throw error;
    }
  }

  async updateMemberRole(
    workspaceId: string,
    actorUserId: string,
    targetUserId: string,
    input: UpdateMemberRoleRequest,
  ): Promise<WorkspaceMember> {
    return this.database.getClient().$transaction(async (tx) => {
      await this.assertActorIsOwnerInTx(tx, workspaceId, actorUserId);

      const existing = await tx.membership.findUnique({
        where: {
          workspaceId_userId: { workspaceId, userId: targetUserId },
        },
        select: {
          id: true,
          role: true,
          user: { select: { email: true } },
        },
      });

      if (!existing) {
        throw new NotFoundException('Workspace membership not found.');
      }

      if (existing.role === MembershipRole.OWNER && input.role !== MembershipRole.OWNER) {
        const ownerCount = await tx.membership.count({
          where: { workspaceId, role: MembershipRole.OWNER },
        });
        if (ownerCount <= 1) {
          throw new ConflictException('Cannot demote the final OWNER of a workspace.');
        }
      }

      const updated = await tx.membership.update({
        where: { id: existing.id },
        data: { role: input.role },
        select: {
          id: true,
          workspaceId: true,
          userId: true,
          role: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'membership.role_changed',
        resourceType: 'membership',
        resourceId: updated.id,
        metadata: {
          targetUserId,
          previousRole: existing.role,
          newRole: updated.role,
        },
      });

      return {
        id: updated.id,
        workspaceId: updated.workspaceId,
        userId: updated.userId,
        email: existing.user.email,
        role: updated.role,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  async removeMember(
    workspaceId: string,
    actorUserId: string,
    targetUserId: string,
  ): Promise<{ ok: true }> {
    return this.database.getClient().$transaction(async (tx) => {
      await this.assertActorIsOwnerInTx(tx, workspaceId, actorUserId);

      const existing = await tx.membership.findUnique({
        where: {
          workspaceId_userId: { workspaceId, userId: targetUserId },
        },
        select: { id: true, role: true },
      });

      if (!existing) {
        throw new NotFoundException('Workspace membership not found.');
      }

      if (existing.role === MembershipRole.OWNER) {
        const ownerCount = await tx.membership.count({
          where: { workspaceId, role: MembershipRole.OWNER },
        });
        if (ownerCount <= 1) {
          throw new ConflictException('Cannot remove the final OWNER of a workspace.');
        }
      }

      await tx.membership.delete({ where: { id: existing.id } });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'membership.removed',
        resourceType: 'membership',
        resourceId: existing.id,
        metadata: { targetUserId, removedRole: existing.role },
      });

      return { ok: true };
    });
  }

  assertUuid(value: string, label: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      throw new BadRequestException(`Invalid ${label}.`);
    }
    return value;
  }
}
