import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AddMemberSchema,
  CreateWorkspaceSchema,
  UpdateMemberRoleSchema,
  UpdateWorkspaceSchema,
  UserIdSchema,
  WORKFLOW_TEMPLATES,
  type WorkspaceDashboardSummary,
  type WorkspaceDetail,
  type WorkspaceMember,
  type WorkflowTemplate,
} from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { WorkspacesService } from './workspaces.service';

@ApiTags('Workspaces')
@ApiCookieAuth()
@Controller('workspaces')
@UseGuards(SessionAuthGuard)
export class WorkspacesController {
  constructor(@Inject(WorkspacesService) private readonly workspacesService: WorkspacesService) {}

  @Get()
  @ApiOperation({ summary: 'List workspaces accessible to the authenticated user' })
  async list(@Req() req: AuthenticatedRequest): Promise<{ workspaces: WorkspaceDetail[] }> {
    const workspaces = await this.workspacesService.listForUser(req.auth!.userId);
    return { workspaces };
  }

  @Post()
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new workspace with the caller as OWNER' })
  async create(@Body() body: unknown, @Req() req: AuthenticatedRequest): Promise<WorkspaceDetail> {
    const input = parseZodInput(CreateWorkspaceSchema, body, 'Invalid workspace payload');
    return this.workspacesService.createWorkspace(req.auth!.userId, input);
  }

  @Get(':wid')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workspace:read')
  @ApiOperation({ summary: 'Read workspace details (member only)' })
  async getOne(@Req() req: AuthenticatedRequest): Promise<WorkspaceDetail> {
    const membership = req.workspaceMembership!;
    return this.workspacesService.getWorkspace(membership.workspaceId, membership.role);
  }

  @Get(':wid/dashboard')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workspace:read')
  @ApiOperation({ summary: 'Read real PostgreSQL-aggregated workspace dashboard summary' })
  async getDashboard(@Req() req: AuthenticatedRequest): Promise<WorkspaceDashboardSummary> {
    return this.workspacesService.getDashboardSummary(req.workspaceMembership!.workspaceId);
  }

  @Get(':wid/templates')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'List original FlowForge AI workflow templates (fixture-ready)' })
  listTemplates(): { templates: readonly WorkflowTemplate[] } {
    return { templates: WORKFLOW_TEMPLATES };
  }

  @Patch(':wid')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workspace:update')
  @ApiOperation({ summary: 'Update workspace name or slug (OWNER only)' })
  async update(@Body() body: unknown, @Req() req: AuthenticatedRequest): Promise<WorkspaceDetail> {
    const input = parseZodInput(UpdateWorkspaceSchema, body, 'Invalid workspace update payload');
    const membership = req.workspaceMembership!;
    return this.workspacesService.updateWorkspace(
      membership.workspaceId,
      req.auth!.userId,
      membership.role,
      input,
    );
  }

  @Get(':wid/members')
  @ApiTags('Members')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('members:read')
  @ApiOperation({ summary: 'List workspace members (OWNER only)' })
  async listMembers(@Req() req: AuthenticatedRequest): Promise<{ members: WorkspaceMember[] }> {
    const members = await this.workspacesService.listMembers(req.workspaceMembership!.workspaceId);
    return { members };
  }

  @Post(':wid/members')
  @ApiTags('Members')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('members:manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add an existing registered user to the workspace (OWNER only)' })
  async addMember(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkspaceMember> {
    const input = parseZodInput(AddMemberSchema, body, 'Invalid member payload');
    return this.workspacesService.addMember(
      req.workspaceMembership!.workspaceId,
      req.auth!.userId,
      input,
    );
  }

  @Patch(':wid/members/:uid')
  @ApiTags('Members')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('members:manage')
  @ApiOperation({ summary: 'Update a workspace member role (OWNER only, last-owner protected)' })
  async updateMemberRole(
    @Param('uid') uid: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkspaceMember> {
    const targetUserId = parseZodInput(UserIdSchema, uid, 'Invalid user ID');
    const input = parseZodInput(UpdateMemberRoleSchema, body, 'Invalid role update payload');
    return this.workspacesService.updateMemberRole(
      req.workspaceMembership!.workspaceId,
      req.auth!.userId,
      targetUserId,
      input,
    );
  }

  @Delete(':wid/members/:uid')
  @ApiTags('Members')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('members:manage')
  @ApiOperation({ summary: 'Remove a workspace member (OWNER only, last-owner protected)' })
  async removeMember(
    @Param('uid') uid: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ ok: true }> {
    const targetUserId = parseZodInput(UserIdSchema, uid, 'Invalid user ID');
    return this.workspacesService.removeMember(
      req.workspaceMembership!.workspaceId,
      req.auth!.userId,
      targetUserId,
    );
  }
}
