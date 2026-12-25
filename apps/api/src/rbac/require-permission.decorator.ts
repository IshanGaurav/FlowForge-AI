import { SetMetadata } from '@nestjs/common';
import type { WorkspacePermission } from '@flowforge/contracts';

export const REQUIRED_PERMISSION_KEY = 'flowforge:required_permission';

export const RequirePermission = (permission: WorkspacePermission) =>
  SetMetadata(REQUIRED_PERMISSION_KEY, permission);
