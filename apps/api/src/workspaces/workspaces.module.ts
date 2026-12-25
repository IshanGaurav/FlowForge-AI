import { Module } from '@nestjs/common';
import { WorkspacePermissionGuard } from '../rbac/workspace-permission.guard';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

@Module({
  controllers: [WorkspacesController],
  providers: [WorkspacesService, WorkspacePermissionGuard],
  exports: [WorkspacesService],
})
export class WorkspacesModule {}
