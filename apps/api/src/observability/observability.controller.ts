import { Controller, Get, Inject, Query, Req, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ObservabilityEvaluationQuerySchema,
  ObservabilitySummaryQuerySchema,
  type ObservabilityEvaluationResponse,
  type WorkspaceObservabilitySummary,
} from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { ObservabilityService } from './observability.service';

@ApiTags('Observability')
@ApiCookieAuth()
@Controller('workspaces/:wid/observability')
@UseGuards(SessionAuthGuard)
export class ObservabilityController {
  constructor(
    @Inject(ObservabilityService) private readonly observabilityService: ObservabilityService,
  ) {}

  @Get('summary')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({
    summary: 'Get workspace-scoped execution, retry, AI, approval, and effect metrics',
  })
  async getSummary(
    @Query() query: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<WorkspaceObservabilitySummary> {
    const parsed = parseZodInput(
      ObservabilitySummaryQuerySchema,
      query,
      'Invalid observability time-window query',
    );
    return this.observabilityService.getSummary(
      req.workspaceMembership!.workspaceId,
      parsed.window,
    );
  }

  @Get('evaluation')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({ summary: 'Get versioned deterministic offline AI evaluation report' })
  async getEvaluation(@Query() query: unknown): Promise<ObservabilityEvaluationResponse> {
    const parsed = parseZodInput(
      ObservabilityEvaluationQuerySchema,
      query,
      'Invalid evaluation dataset query',
    );
    return this.observabilityService.getEvaluationReport(parsed.dataset);
  }
}
