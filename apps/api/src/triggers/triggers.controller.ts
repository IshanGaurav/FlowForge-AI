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
  CreateTriggerRequestSchema,
  UpdateTriggerRequestSchema,
  UuidSchema,
  WorkflowIdSchema,
  type TriggerSummary,
  type WebhookDeliverySummary,
} from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { TriggersService } from './triggers.service';

@ApiTags('Triggers')
@ApiCookieAuth()
@Controller('workspaces/:wid')
@UseGuards(SessionAuthGuard)
export class TriggersController {
  constructor(@Inject(TriggersService) private readonly triggersService: TriggersService) {}

  @Get('workflows/:id/triggers')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'List webhook and schedule triggers configured for a workflow' })
  async list(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ triggers: TriggerSummary[] }> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    return this.triggersService.listForWorkflow(req.workspaceMembership!.workspaceId, workflowId);
  }

  @Post('workflows/:id/triggers')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:write')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a webhook or UTC schedule trigger bound to a published version',
  })
  async create(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<TriggerSummary> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    const input = parseZodInput(
      CreateTriggerRequestSchema,
      body,
      'Invalid trigger creation payload',
    );
    return this.triggersService.create(
      req.workspaceMembership!.workspaceId,
      workflowId,
      req.auth!.userId,
      input,
    );
  }

  @Patch('workflows/:id/triggers/:tid')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:write')
  @ApiOperation({ summary: 'Update, enable/disable, or explicitly rebind a trigger version' })
  async update(
    @Param('id') id: string,
    @Param('tid') tid: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<TriggerSummary> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    const triggerId = parseZodInput(UuidSchema, tid, 'Invalid trigger ID');
    const input = parseZodInput(UpdateTriggerRequestSchema, body, 'Invalid trigger update payload');
    return this.triggersService.update(
      req.workspaceMembership!.workspaceId,
      workflowId,
      triggerId,
      req.auth!.userId,
      input,
    );
  }

  @Delete('workflows/:id/triggers/:tid')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('workflows:write')
  @ApiOperation({ summary: 'Delete or disable a trigger while preserving historical runs' })
  async remove(
    @Param('id') id: string,
    @Param('tid') tid: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ ok: true }> {
    const workflowId = parseZodInput(WorkflowIdSchema, id, 'Invalid workflow ID');
    const triggerId = parseZodInput(UuidSchema, tid, 'Invalid trigger ID');
    return this.triggersService.delete(
      req.workspaceMembership!.workspaceId,
      workflowId,
      triggerId,
      req.auth!.userId,
    );
  }

  @Get('triggers/:tid/deliveries')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Inspect recent sanitized webhook delivery metadata for a trigger' })
  async listDeliveries(
    @Param('tid') tid: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ deliveries: WebhookDeliverySummary[] }> {
    const triggerId = parseZodInput(UuidSchema, tid, 'Invalid trigger ID');
    return this.triggersService.listDeliveries(req.workspaceMembership!.workspaceId, triggerId);
  }
}
