import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiCookieAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  CreateWorkflowRunRequestSchema,
  IdempotencyKeySchema,
  ListRunEventsQuerySchema,
  ListWorkflowRunsQuerySchema,
  RerunWorkflowRunRequestSchema,
  WorkflowIdSchema,
  WorkflowRunIdSchema,
  type CreateWorkflowRunResponse,
  type ListRunEventsResponse,
  type ListWorkflowRunsResponse,
  type WorkflowRunDetail,
  type WorkflowRunSummary,
} from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { RunsService } from './runs.service';

@ApiTags('Executions')
@ApiCookieAuth()
@Controller('workspaces/:wid')
@UseGuards(SessionAuthGuard)
export class RunsController {
  constructor(@Inject(RunsService) private readonly runsService: RunsService) {}

  @Post('workflows/:id/runs')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:execute')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Scoped idempotency key for safe manual trigger retries.',
  })
  @ApiOperation({
    summary: 'Enqueue a new durable workflow run against an immutable published version',
  })
  async createRun(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @Req() req: AuthenticatedRequest,
  ): Promise<CreateWorkflowRunResponse> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    const parsedBody = parseZodInput(
      CreateWorkflowRunRequestSchema,
      body ?? {},
      'Invalid workflow run payload',
    );
    const idempotencyKey =
      idempotencyKeyHeader !== undefined && idempotencyKeyHeader.trim().length > 0
        ? parseZodInput(IdempotencyKeySchema, idempotencyKeyHeader, 'Invalid Idempotency-Key')
        : null;

    return this.runsService.createRun(
      req.workspaceMembership!.workspaceId,
      workflowId,
      req.auth!.userId,
      parsedBody,
      idempotencyKey,
    );
  }

  @Get('runs')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'List workspace workflow runs with bounded cursor pagination' })
  async listRuns(
    @Query() query: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<ListWorkflowRunsResponse> {
    const parsedQuery = parseZodInput(
      ListWorkflowRunsQuerySchema,
      query,
      'Invalid workflow runs query',
    );
    return this.runsService.listRuns(req.workspaceMembership!.workspaceId, parsedQuery);
  }

  @Get('runs/:rid')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Read full execution status, node progress, and attempt history' })
  async getRun(
    @Param('rid') rid: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkflowRunDetail> {
    const runId = parseZodInput(WorkflowRunIdSchema, rid, 'Invalid workflow run ID');
    return this.runsService.getRunDetail(req.workspaceMembership!.workspaceId, runId);
  }

  @Get('runs/:rid/events')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Read ordered durable execution events (cursor-based, SSE-ready)' })
  async listEvents(
    @Param('rid') rid: string,
    @Query() query: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<ListRunEventsResponse> {
    const runId = parseZodInput(WorkflowRunIdSchema, rid, 'Invalid workflow run ID');
    const parsedQuery = parseZodInput(ListRunEventsQuerySchema, query, 'Invalid run events query');
    return this.runsService.listRunEvents(req.workspaceMembership!.workspaceId, runId, parsedQuery);
  }

  @Post('runs/:rid/cancel')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:execute')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request cooperative cancellation of a workflow run' })
  async cancelRun(
    @Param('rid') rid: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkflowRunSummary> {
    const runId = parseZodInput(WorkflowRunIdSchema, rid, 'Invalid workflow run ID');
    return this.runsService.cancelRun(
      req.workspaceMembership!.workspaceId,
      runId,
      req.auth!.userId,
    );
  }

  @Post('runs/:rid/rerun')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:execute')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Scoped idempotency key for safe rerun requests.',
  })
  @ApiOperation({
    summary: 'Create a new run against the original immutable workflow version',
  })
  async rerun(
    @Param('rid') rid: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @Req() req: AuthenticatedRequest,
  ): Promise<CreateWorkflowRunResponse> {
    const runId = parseZodInput(WorkflowRunIdSchema, rid, 'Invalid workflow run ID');
    const parsedBody = parseZodInput(
      RerunWorkflowRunRequestSchema,
      body ?? {},
      'Invalid rerun payload',
    );
    const idempotencyKey =
      idempotencyKeyHeader !== undefined && idempotencyKeyHeader.trim().length > 0
        ? parseZodInput(IdempotencyKeySchema, idempotencyKeyHeader, 'Invalid Idempotency-Key')
        : null;

    return this.runsService.rerun(
      req.workspaceMembership!.workspaceId,
      runId,
      req.auth!.userId,
      parsedBody,
      idempotencyKey,
    );
  }
}
