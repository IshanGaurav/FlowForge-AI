import { Controller, Get, Inject, Param, Query, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ListAuditEventsQuerySchema, UuidSchema } from '@flowforge/contracts';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { AuditService } from './audit.service';

@ApiTags('Audit')
@ApiCookieAuth()
@Controller('workspaces/:wid/audit-events')
@UseGuards(SessionAuthGuard, WorkspacePermissionGuard)
export class AuditController {
  constructor(@Inject(AuditService) private readonly auditService: AuditService) {}

  @Get()
  @RequirePermission('audit:read')
  @ApiOperation({ summary: 'Query append-only workspace audit trail (OWNER only)' })
  async listAuditEvents(@Param('wid') wid: string, @Query() query: Record<string, unknown>) {
    const workspaceId = parseZodInput(UuidSchema, wid, 'Invalid workspaceId');
    const parsedQuery = parseZodInput(ListAuditEventsQuerySchema, query, 'Invalid query');
    return this.auditService.listEvents(workspaceId, parsedQuery);
  }
}
