import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  DecideApprovalRequestSchema,
  ListApprovalsQuerySchema,
  UuidSchema,
} from '@flowforge/contracts';
import { OriginCheckGuard } from '../auth/origin-check.guard';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { ApprovalsService } from './approvals.service';

@ApiTags('Approvals')
@ApiCookieAuth()
@Controller('workspaces/:wid/approvals')
@UseGuards(SessionAuthGuard, WorkspacePermissionGuard)
export class ApprovalsController {
  constructor(@Inject(ApprovalsService) private readonly approvalsService: ApprovalsService) {}

  @Get()
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'List workspace human approval requests and decisions' })
  async listApprovals(@Param('wid') wid: string, @Query() query: Record<string, unknown>) {
    const workspaceId = parseZodInput(UuidSchema, wid, 'Invalid workspaceId');
    const parsedQuery = parseZodInput(ListApprovalsQuerySchema, query, 'Invalid query');
    return this.approvalsService.listApprovals(workspaceId, parsedQuery);
  }

  @Get(':aid')
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Get exact-action approval detail and linked external effects' })
  async getApprovalDetail(@Param('wid') wid: string, @Param('aid') aid: string) {
    const workspaceId = parseZodInput(UuidSchema, wid, 'Invalid workspaceId');
    const approvalId = parseZodInput(UuidSchema, aid, 'Invalid approvalId');
    return this.approvalsService.getApprovalDetail(workspaceId, approvalId);
  }

  @Post(':aid/decision')
  @HttpCode(HttpStatus.OK)
  @UseGuards(OriginCheckGuard, CsrfGuard)
  @RequirePermission('approvals:decide')
  @ApiOperation({
    summary: 'Approve or reject a pending exact-action approval (OWNER/APPROVER only)',
  })
  async decideApproval(
    @Param('wid') wid: string,
    @Param('aid') aid: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const workspaceId = parseZodInput(UuidSchema, wid, 'Invalid workspaceId');
    const approvalId = parseZodInput(UuidSchema, aid, 'Invalid approvalId');
    const parsedBody = parseZodInput(DecideApprovalRequestSchema, body, 'Invalid decision payload');
    return this.approvalsService.decideApproval(
      workspaceId,
      approvalId,
      req.auth!.userId,
      parsedBody,
    );
  }
}
