import {
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { authorizeMetricsScrapeRequest } from '@flowforge/telemetry';
import { ApiConfigService } from '../config/api-config.service';
import { MetricsService } from './metrics.service';

@Controller('metrics')
export class MetricsController {
  constructor(
    @Inject(MetricsService) private readonly metricsService: MetricsService,
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
  ) {}

  @Get()
  @ApiExcludeEndpoint()
  async scrape(@Req() req: Request, @Res() res: Response): Promise<void> {
    const auth = authorizeMetricsScrapeRequest({
      headers: req.headers,
      remoteAddress: req.socket?.remoteAddress,
      localAddress: req.socket?.localAddress,
      expectedToken: this.config.metricsScrapeToken,
      bindHost: this.config.host,
      nodeEnv: this.config.nodeEnv,
      additionalTrustedHosts: this.config.metricsAdditionalTrustedHosts,
      allowSelfIpHost: this.config.metricsAllowSelfIpHost,
    });
    if (!auth.allowed) {
      if (auth.status === 401) {
        throw new UnauthorizedException(auth.message);
      }
      throw new ForbiddenException(auth.message);
    }

    const body = await this.metricsService.renderPrometheus();
    res.status(200);
    res.setHeader('Content-Type', this.metricsService.metrics.registry.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.send(body);
  }
}
