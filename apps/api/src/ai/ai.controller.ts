import { Body, Controller, Get, Inject, Patch, Req, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  UpdateWorkspaceAiPolicyRequestSchema,
  type AiProvidersStatusResponse,
  type WorkspaceAiPolicyDto,
  type WorkspaceAiUsageSummary,
} from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { AiService } from './ai.service';

@ApiTags('AI Policy & Quotas')
@ApiCookieAuth()
@Controller('workspaces/:wid/ai')
@UseGuards(SessionAuthGuard)
export class AiController {
  constructor(@Inject(AiService) private readonly aiService: AiService) {}

  @Get('policy')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Get workspace AI provider, model, MCP tool, and budget policy' })
  async getPolicy(@Req() req: AuthenticatedRequest): Promise<WorkspaceAiPolicyDto> {
    return this.aiService.getPolicy(req.workspaceMembership!.workspaceId);
  }

  @Patch('policy')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('credentials:manage')
  @ApiOperation({ summary: 'Update workspace AI policy (OWNER only, CSRF-protected)' })
  async updatePolicy(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkspaceAiPolicyDto> {
    const input = parseZodInput(
      UpdateWorkspaceAiPolicyRequestSchema,
      body,
      'Invalid workspace AI policy update payload',
    );
    return this.aiService.updatePolicy(
      req.workspaceMembership!.workspaceId,
      req.auth!.userId,
      input,
    );
  }

  @Get('usage')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Get live hourly workspace and global AI quota consumption' })
  async getUsage(@Req() req: AuthenticatedRequest): Promise<WorkspaceAiUsageSummary> {
    return this.aiService.getUsage(req.workspaceMembership!.workspaceId);
  }

  @Get('providers')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'List AI provider availability, zero-cost status, and MCP tools' })
  async getProviders(@Req() req: AuthenticatedRequest): Promise<AiProvidersStatusResponse> {
    return this.aiService.getProvidersStatus(req.workspaceMembership!.workspaceId);
  }
}
