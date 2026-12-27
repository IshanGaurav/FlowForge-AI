import { DynamicModule, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { AiModule } from './ai/ai.module';
import { ApprovalsModule } from './approvals/approvals.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { CorrelationIdMiddleware } from './common/middleware/correlation-id.middleware';
import { ConfigModule } from './config/config.module';
import type { ApiConfig } from './config/env';
import { CredentialsModule } from './credentials/credentials.module';
import { HealthModule } from './health/health.module';
import { DatabaseModule } from './infrastructure/database/database.module';
import { QueueModule } from './infrastructure/queue/queue.module';
import { MetricsModule } from './metrics/metrics.module';
import { ObservabilityModule } from './observability/observability.module';
import { RunsModule } from './runs/runs.module';
import { TriggersModule } from './triggers/triggers.module';
import { WorkflowsModule } from './workflows/workflows.module';
import { WorkspacesModule } from './workspaces/workspaces.module';

@Module({})
export class AppModule implements NestModule {
  static forRoot(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        DatabaseModule,
        QueueModule,
        MetricsModule,
        AuditModule,
        AiModule,
        AuthModule,
        HealthModule,
        ObservabilityModule,
        WorkspacesModule,
        CredentialsModule,
        WorkflowsModule,
        TriggersModule,
        RunsModule,
        ApprovalsModule,
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // NestJS 12 / path-to-regexp v8 requires named optional wildcard syntax (`{*path}`).
    consumer.apply(CorrelationIdMiddleware).forRoutes('{*path}');
  }
}
