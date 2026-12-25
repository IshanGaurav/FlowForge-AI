import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import type { DependencyHealth } from '@flowforge/contracts';
import { checkDatabaseHealth, createPrismaClient, type PrismaClient } from '@flowforge/database';
import { ApiConfigService } from '../../config/api-config.service';

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly client: PrismaClient;

  constructor(@Inject(ApiConfigService) private readonly config: ApiConfigService) {
    this.client = createPrismaClient(this.config.databaseUrl);
  }

  getClient(): PrismaClient {
    return this.client;
  }

  async checkHealth(): Promise<DependencyHealth> {
    return checkDatabaseHealth(this.client, this.config.healthCheckTimeoutMs);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}
