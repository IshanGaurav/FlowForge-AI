import { Inject, Injectable } from '@nestjs/common';
import type { LivenessResponse, ReadinessResponse } from '@flowforge/contracts';
import { DatabaseService } from '../infrastructure/database/database.service';
import { ValkeyService } from '../infrastructure/queue/valkey.service';

const SERVICE_NAME = '@flowforge/api';
const SERVICE_VERSION = '0.1.0';

@Injectable()
export class HealthService {
  constructor(
    @Inject(DatabaseService) private readonly databaseService: DatabaseService,
    @Inject(ValkeyService) private readonly valkeyService: ValkeyService,
  ) {}

  getLiveness(): LivenessResponse {
    return {
      status: 'ok',
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.max(0, Math.round(process.uptime() * 100) / 100),
    };
  }

  async getReadiness(): Promise<ReadinessResponse> {
    const [postgres, valkey] = await Promise.all([
      this.databaseService.checkHealth(),
      this.valkeyService.checkHealth(),
    ]);

    const ready = postgres.status === 'up' && valkey.status === 'up';

    return {
      status: ready ? 'ready' : 'unavailable',
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      timestamp: new Date().toISOString(),
      dependencies: {
        postgres,
        valkey,
      },
    };
  }
}
