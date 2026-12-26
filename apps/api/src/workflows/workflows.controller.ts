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
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  CreateWorkflowSchema,
  ListWorkflowsQuerySchema,
  PublishWorkflowSchema,
  UpdateWorkflowSchema,
  ValidateWorkflowRequestSchema,
  WorkflowIdSchema,
  WorkflowVersionIdSchema,
  type GraphValidationSummary,
  type PaginationMeta,
  type PublishWorkflowResponse,
  type WorkflowDetail,
  type WorkflowSummary,
  type WorkflowVersionSummary,
} from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { WorkflowsService } from './workflows.service';

@ApiTags('Workflows')
@ApiCookieAuth()
@Controller('workspaces/:wid/workflows')
@UseGuards(SessionAuthGuard)
export class WorkflowsController {
  constructor(@Inject(WorkflowsService) private readonly workflowsService: WorkflowsService) {}

  @Get()
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'List workflows in a workspace with bounded cursor pagination' })
  async list(
    @Query() query: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ workflows: WorkflowSummary[]; pagination: PaginationMeta }> {
    const parsedQuery = parseZodInput(
      ListWorkflowsQuerySchema,
      query,
      'Invalid workflow list query',
    );
    return this.workflowsService.list(req.workspaceMembership!.workspaceId, parsedQuery);
  }

  @Post()
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:write')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new draft workflow' })
  async create(@Body() body: unknown, @Req() req: AuthenticatedRequest): Promise<WorkflowDetail> {
    const input = parseZodInput(CreateWorkflowSchema, body, 'Invalid workflow creation payload');
    return this.workflowsService.create(
      req.workspaceMembership!.workspaceId,
      req.auth!.userId,
      input,
    );
  }

  @Get(':id')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Read a workflow draft by ID within the authorized workspace' })
  async getOne(@Param('id') id: string, @Req() req: AuthenticatedRequest): Promise<WorkflowDetail> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    return this.workflowsService.getById(req.workspaceMembership!.workspaceId, workflowId);
  }

  @Patch(':id')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:write')
  @ApiOperation({ summary: 'Update a workflow draft with optimistic concurrency control' })
  async update(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkflowDetail> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    const input = parseZodInput(UpdateWorkflowSchema, body, 'Invalid workflow update payload');
    return this.workflowsService.update(
      req.workspaceMembership!.workspaceId,
      workflowId,
      req.auth!.userId,
      input,
    );
  }

  @Delete(':id')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:archive')
  @ApiOperation({ summary: 'Archive a workflow without destroying published history' })
  async archive(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkflowDetail> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    return this.workflowsService.archive(
      req.workspaceMembership!.workspaceId,
      workflowId,
      req.auth!.userId,
    );
  }

  @Post(':id/duplicate')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:write')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Duplicate a workflow as a new draft in the same workspace' })
  async duplicate(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkflowDetail> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    return this.workflowsService.duplicate(
      req.workspaceMembership!.workspaceId,
      workflowId,
      req.auth!.userId,
    );
  }

  @Post(':id/validate')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validate a workflow draft graph using Kahn topological sorting' })
  async validate(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<GraphValidationSummary> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    const input = parseZodInput(
      ValidateWorkflowRequestSchema,
      body ?? {},
      'Invalid validation payload',
    );
    return this.workflowsService.validate(
      req.workspaceMembership!.workspaceId,
      workflowId,
      input.definition,
    );
  }

  @Post(':id/publish')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:publish')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Validate and publish an immutable workflow version snapshot' })
  async publish(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<PublishWorkflowResponse> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    const input = parseZodInput(PublishWorkflowSchema, body, 'Invalid publish payload');
    return this.workflowsService.publish(
      req.workspaceMembership!.workspaceId,
      workflowId,
      req.auth!.userId,
      input,
    );
  }

  @Get(':id/versions')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'List immutable published versions of a workflow' })
  async listVersions(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ versions: WorkflowVersionSummary[] }> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    return this.workflowsService.listVersions(req.workspaceMembership!.workspaceId, workflowId);
  }

  @Get(':id/versions/:vid')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Read a specific immutable published workflow version and its layout' })
  async getVersion(
    @Param('id') id: string,
    @Param('vid') vid: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkflowVersionSummary> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    const versionId = parseZodInput(WorkflowVersionIdSchema, vid, 'Invalid workflow version ID');
    return this.workflowsService.getVersionById(
      req.workspaceMembership!.workspaceId,
      workflowId,
      versionId,
    );
  }
}
