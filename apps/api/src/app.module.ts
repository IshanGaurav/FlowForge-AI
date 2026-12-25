import { DynamicModule, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { CorrelationIdMiddleware } from './common/middleware/correlation-id.middleware';
import { ConfigModule } from './config/config.module';
import type { ApiConfig } from './config/env';
import { HealthModule } from './health/health.module';
import { DatabaseModule } from './infrastructure/database/database.module';
import { QueueModule } from './infrastructure/queue/queue.module';

@Module({})
export class AppModule implements NestModule {
  static forRoot(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [ConfigModule.forRoot(config), DatabaseModule, QueueModule, HealthModule],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // NestJS 12 / path-to-regexp v8 requires named optional wildcard syntax (`{*path}`).
    consumer.apply(CorrelationIdMiddleware).forRoutes('{*path}');
  }
}
