import { z } from 'zod';
import type { MembershipRole } from './enums';

export const WorkspacePermissionSchema = z.enum([
  'workspace:read',
  'workspace:update',
  'members:read',
  'members:manage',
  'workflows:read',
  'workflows:write',
  'workflows:publish',
  'workflows:archive',
  'workflows:execute',
  'credentials:manage',
  'approvals:decide',
  'audit:read',
]);

export type WorkspacePermission = z.infer<typeof WorkspacePermissionSchema>;

/**
 * Centralized Phase 3 RBAC permission matrix aligned with the Phase 1 specification.
 * Default deny: any permission not explicitly listed for a role is rejected.
 */
export const ROLE_PERMISSIONS: Readonly<Record<MembershipRole, ReadonlySet<WorkspacePermission>>> =
  {
    OWNER: new Set<WorkspacePermission>([
      'workspace:read',
      'workspace:update',
      'members:read',
      'members:manage',
      'workflows:read',
      'workflows:write',
      'workflows:publish',
      'workflows:archive',
      'workflows:execute',
      'credentials:manage',
      'approvals:decide',
      'audit:read',
    ]),
    EDITOR: new Set<WorkspacePermission>([
      'workspace:read',
      'workflows:read',
      'workflows:write',
      'workflows:publish',
      'workflows:archive',
      'workflows:execute',
    ]),
    APPROVER: new Set<WorkspacePermission>([
      'workspace:read',
      'workflows:read',
      'approvals:decide',
    ]),
    VIEWER: new Set<WorkspacePermission>(['workspace:read', 'workflows:read']),
  };

export function hasWorkspacePermission(
  role: MembershipRole,
  permission: WorkspacePermission,
): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function listPermissionsForRole(role: MembershipRole): readonly WorkspacePermission[] {
  return Array.from(ROLE_PERMISSIONS[role]);
}
