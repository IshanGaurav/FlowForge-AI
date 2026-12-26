import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { RunsController } from './runs.controller';
import { RunsService } from './runs.service';
import { RunsSseService } from './runs-sse.service';

@Module({
  imports: [AuthModule, AuditModule],
  controllers: [RunsController],
  providers: [RunsService, RunsSseService],
  exports: [RunsService, RunsSseService],
})
export class RunsModule {}
