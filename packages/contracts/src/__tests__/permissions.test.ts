import { describe, expect, it } from 'vitest';
import { hasWorkspacePermission } from '../permissions';

describe('RBAC permission matrix', () => {
  it('grants OWNER full workspace, member, workflow, and future permissions', () => {
    expect(hasWorkspacePermission('OWNER', 'workspace:update')).toBe(true);
    expect(hasWorkspacePermission('OWNER', 'members:manage')).toBe(true);
    expect(hasWorkspacePermission('OWNER', 'workflows:publish')).toBe(true);
    expect(hasWorkspacePermission('OWNER', 'credentials:manage')).toBe(true);
    expect(hasWorkspacePermission('OWNER', 'approvals:decide')).toBe(true);
  });

  it('allows EDITOR workflow management but denies member, credential, and approval management', () => {
    expect(hasWorkspacePermission('EDITOR', 'workflows:write')).toBe(true);
    expect(hasWorkspacePermission('EDITOR', 'workflows:publish')).toBe(true);
    expect(hasWorkspacePermission('EDITOR', 'workflows:archive')).toBe(true);
    expect(hasWorkspacePermission('EDITOR', 'members:read')).toBe(false);
    expect(hasWorkspacePermission('EDITOR', 'members:manage')).toBe(false);
    expect(hasWorkspacePermission('EDITOR', 'credentials:manage')).toBe(false);
    expect(hasWorkspacePermission('EDITOR', 'approvals:decide')).toBe(false);
  });

  it('allows APPROVER read and approval decision but denies workflow edits and member management', () => {
    expect(hasWorkspacePermission('APPROVER', 'workflows:read')).toBe(true);
    expect(hasWorkspacePermission('APPROVER', 'approvals:decide')).toBe(true);
    expect(hasWorkspacePermission('APPROVER', 'workflows:write')).toBe(false);
    expect(hasWorkspacePermission('APPROVER', 'members:manage')).toBe(false);
  });

  it('restricts VIEWER to read-only access', () => {
    expect(hasWorkspacePermission('VIEWER', 'workspace:read')).toBe(true);
    expect(hasWorkspacePermission('VIEWER', 'workflows:read')).toBe(true);
    expect(hasWorkspacePermission('VIEWER', 'workflows:write')).toBe(false);
    expect(hasWorkspacePermission('VIEWER', 'workflows:publish')).toBe(false);
    expect(hasWorkspacePermission('VIEWER', 'members:manage')).toBe(false);
    expect(hasWorkspacePermission('VIEWER', 'approvals:decide')).toBe(false);
  });
});
