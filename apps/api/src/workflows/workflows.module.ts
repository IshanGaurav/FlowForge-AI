import { Module } from '@nestjs/common';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { WorkflowsController } from './workflows.controller';
import { WorkflowsService } from './workflows.service';

@Module({
  controllers: [WorkflowsController],
  providers: [WorkflowsService, WorkspacePermissionGuard],
})
export class WorkflowsModule {}
