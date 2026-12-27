import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  hasWorkspacePermission,
  WorkspaceIdSchema,
  type WorkspacePermission,
} from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { DatabaseService } from '../infrastructure/database/database.service';
import { REQUIRED_PERMISSION_KEY } from './require-permission.decorator';

/**
 * Default-deny RBAC & multi-tenant membership guard.
 * Derives actor strictly from validated `req.auth` (never from request body/headers)
 * and verifies workspace membership and explicit permission before handler execution.
 */
@Injectable()
export class WorkspacePermissionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.auth) {
      throw new UnauthorizedException('Authentication required.');
    }

    const widParam = request.params?.wid;
    const parsedWid = WorkspaceIdSchema.safeParse(widParam);
    if (!parsedWid.success) {
      throw new BadRequestException('Invalid workspace ID.');
    }

    const requiredPermission = this.reflector.getAllAndOverride<WorkspacePermission | undefined>(
      REQUIRED_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );

    // Default deny if a workspace-scoped route forgets to declare its permission.
    if (!requiredPermission) {
      throw new ForbiddenException('Access denied.');
    }

    const membership = await this.database.getClient().membership.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId: parsedWid.data,
          userId: request.auth.userId,
        },
      },
      select: {
        role: true,
        workspaceId: true,
        userId: true,
      },
    });

    if (!membership || !hasWorkspacePermission(membership.role, requiredPermission)) {
      if (membership && requiredPermission === 'approvals:decide') {
        const aidParam = request.params?.aid;
        const parsedAid = WorkspaceIdSchema.safeParse(aidParam);
        if (parsedAid.success) {
          try {
            await this.database.getClient().auditEvent.create({
              data: {
                workspaceId: parsedWid.data,
                actorUserId: request.auth.userId,
                action: 'approval.unauthorized_attempt',
                resourceType: 'approval',
                resourceId: parsedAid.data,
                metadata: { role: membership.role, requiredPermission },
              },
            });
          } catch {
            // Never mask 403 authorization rejection.
          }
        }
      }
      throw new ForbiddenException('Access denied for this workspace.');
    }

    request.workspaceMembership = {
      workspaceId: membership.workspaceId,
      userId: membership.userId,
      role: membership.role,
    };

    return true;
  }
}
