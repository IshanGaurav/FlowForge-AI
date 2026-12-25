import { Controller, Get, HttpStatus, Inject, Res } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import type { LivenessResponse, ReadinessResponse } from '@flowforge/contracts';
import { HealthService } from './health.service';

@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(@Inject(HealthService) private readonly healthService: HealthService) {}

  @Get('live')
  @ApiOperation({ summary: 'Check whether the API process is operational' })
  @ApiOkResponse({ description: 'API process is alive' })
  getLive(): LivenessResponse {
    return this.healthService.getLiveness();
  }

  @Get('ready')
  @ApiOperation({ summary: 'Verify required PostgreSQL and Valkey dependency connectivity' })
  @ApiOkResponse({ description: 'All required dependencies are reachable' })
  @ApiServiceUnavailableResponse({ description: 'One or more required dependencies are down' })
  async getReady(@Res() res: Response): Promise<void> {
    const readiness: ReadinessResponse = await this.healthService.getReadiness();
    const statusCode =
      readiness.status === 'ready' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;
    res.status(statusCode).json(readiness);
  }
}
