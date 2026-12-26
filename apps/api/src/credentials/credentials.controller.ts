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
  CreateCredentialRequestSchema,
  UpdateCredentialRequestSchema,
  UuidSchema,
  type CredentialReference,
  type CredentialSummary,
  type CredentialTestResult,
} from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { parseZodInput } from '../common/http/zod-validation';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { CredentialsService } from './credentials.service';

@ApiTags('Credentials')
@ApiCookieAuth()
@Controller('workspaces/:wid/credentials')
@UseGuards(SessionAuthGuard)
export class CredentialsController {
  constructor(
    @Inject(CredentialsService) private readonly credentialsService: CredentialsService,
  ) {}

  @Get()
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('credentials:manage')
  @ApiOperation({ summary: 'List workspace credentials (safe metadata only, never secrets)' })
  async list(@Req() req: AuthenticatedRequest): Promise<{ credentials: CredentialSummary[] }> {
    return this.credentialsService.list(req.workspaceMembership!.workspaceId);
  }

  @Get('references')
  @UseGuards(WorkspacePermissionGuard)
  @RequirePermission('workflows:read')
  @ApiOperation({
    summary: 'List active credential references for workflow node configuration dropdowns',
  })
  async listReferences(
    @Req() req: AuthenticatedRequest,
  ): Promise<{ references: CredentialReference[] }> {
    return this.credentialsService.listReferences(req.workspaceMembership!.workspaceId);
  }

  @Post()
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('credentials:manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create an encrypted workspace credential (write-only secret)' })
  async create(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<CredentialSummary> {
    const input = parseZodInput(
      CreateCredentialRequestSchema,
      body,
      'Invalid credential creation payload',
    );
    return this.credentialsService.create(
      req.workspaceMembership!.workspaceId,
      req.auth!.userId,
      input,
    );
  }

  @Patch(':cid')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('credentials:manage')
  @ApiOperation({ summary: 'Update metadata, rotate secret, or re-encrypt with active key' })
  async update(
    @Param('cid') cid: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ): Promise<CredentialSummary> {
    const credentialId = parseZodInput(UuidSchema, cid, 'Invalid credential ID');
    const input = parseZodInput(
      UpdateCredentialRequestSchema,
      body,
      'Invalid credential update payload',
    );
    return this.credentialsService.updateOrRotate(
      req.workspaceMembership!.workspaceId,
      credentialId,
      req.auth!.userId,
      input,
    );
  }

  @Post(':cid/test')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('credentials:manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify encrypted credential integrity or scoped live read access' })
  async testConnection(
    @Param('cid') cid: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<CredentialTestResult> {
    const credentialId = parseZodInput(UuidSchema, cid, 'Invalid credential ID');
    return this.credentialsService.testConnection(
      req.workspaceMembership!.workspaceId,
      credentialId,
      req.auth!.userId,
    );
  }

  @Delete(':cid')
  @UseGuards(CsrfGuard, WorkspacePermissionGuard)
  @RequirePermission('credentials:manage')
  @ApiOperation({ summary: 'Revoke a credential and disable dependent triggers' })
  async revoke(
    @Param('cid') cid: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<CredentialSummary> {
    const credentialId = parseZodInput(UuidSchema, cid, 'Invalid credential ID');
    return this.credentialsService.revoke(
      req.workspaceMembership!.workspaceId,
      credentialId,
      req.auth!.userId,
    );
  }
}
