import { Controller, Headers, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UuidSchema } from '@flowforge/contracts';
import { parseZodInput } from '../common/http/zod-validation';
import { WebhooksService } from './webhooks.service';

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

/**
 * Public GitHub webhook receiver authenticated strictly via raw-body HMAC-SHA256
 * (`X-Hub-Signature-256`). Intentionally bypasses browser session/CSRF guards without
 * weakening protections on any other endpoint.
 */
@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(@Inject(WebhooksService) private readonly webhooksService: WebhooksService) {}

  @Post('github/:connectionId')
  @ApiHeader({ name: 'X-Hub-Signature-256', required: true })
  @ApiHeader({ name: 'X-GitHub-Event', required: true })
  @ApiHeader({ name: 'X-GitHub-Delivery', required: true })
  @ApiOperation({
    summary: 'Ingest a cryptographically signed GitHub webhook event with scoped deduplication',
  })
  async ingestGitHubWebhook(
    @Param('connectionId') rawConnectionId: string,
    @Headers('x-hub-signature-256') signatureHeader: string | undefined,
    @Headers('x-github-event') eventHeader: string | undefined,
    @Headers('x-github-delivery') deliveryHeader: string | undefined,
    @Req() req: RawBodyRequest,
    @Res() res: Response,
  ): Promise<void> {
    const connectionId = parseZodInput(
      UuidSchema,
      rawConnectionId,
      'Invalid webhook connection ID',
    );
    const result = await this.webhooksService.handleGitHubWebhook({
      connectionId,
      rawBody: req.rawBody,
      signatureHeader,
      eventHeader,
      deliveryHeader,
    });
    res.status(result.httpStatus).json(result.body);
  }
}
