'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Trash2, UserPlus } from 'lucide-react';
import type { MembershipRole, WorkspaceMember } from '@flowforge/contracts';
import { apiWorkspaces, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const ROLES: readonly MembershipRole[] = ['OWNER', 'EDITOR', 'APPROVER', 'VIEWER'];

export default function MembersPage() {
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [addEmail, setAddEmail] = useState('');
  const [addRole, setAddRole] = useState<MembershipRole>('EDITOR');
  const [submitting, setSubmitting] = useState(false);

  const loadMembers = useCallback(async () => {
    if (!activeWorkspace || !can('members:read')) {
      setMembers([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await apiWorkspaces.listMembers(activeWorkspace.id);
      setMembers(res.members);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load members.');
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace, can, handleSessionExpired]);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  const handleAddMember = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace || !csrfToken) return;
    setError(null);
    setSubmitting(true);
    try {
      await apiWorkspaces.addMember(
        activeWorkspace.id,
        { email: addEmail.trim(), role: addRole },
        csrfToken,
      );
      setAddEmail('');
      await loadMembers();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to add member.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRoleChange = async (targetUserId: string, role: MembershipRole) => {
    if (!activeWorkspace || !csrfToken) return;
    setError(null);
    try {
      await apiWorkspaces.updateMemberRole(activeWorkspace.id, targetUserId, { role }, csrfToken);
      await loadMembers();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to update role.');
    }
  };

  const handleRemove = async (targetUserId: string) => {
    if (!activeWorkspace || !csrfToken) return;
    setError(null);
    try {
      await apiWorkspaces.removeMember(activeWorkspace.id, targetUserId, csrfToken);
      await loadMembers();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to remove member.');
    }
  };

  if (!user) {
    return (
      <AppShell title="Members & RBAC">
        <Card>
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>Sign in to manage workspace membership and roles.</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/login">
              <Button>Sign in</Button>
            </Link>
          </CardContent>
        </Card>
      </AppShell>
    );
  }

  return (
    <AppShell title="Members & RBAC">
      <div className="space-y-6">
        {!can('members:read') ? (
          <Card>
            <CardHeader>
              <CardTitle>Restricted</CardTitle>
              <CardDescription>
                Your current role ({activeWorkspace?.role}) does not have permission to view or
                manage workspace members.
              </CardDescription>
            </CardHeader>
          </Card>
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle>Add Existing Registered Member</CardTitle>
                <CardDescription>
                  No external email invitation service is used in Phase 3; add an existing FlowForge
                  AI account by its registered email address.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  onSubmit={(e) => void handleAddMember(e)}
                  className="grid gap-3 sm:grid-cols-[1fr_180px_auto] sm:items-end"
                >
                  <div className="space-y-1.5">
                    <Label htmlFor="member-email">Registered Email</Label>
                    <Input
                      id="member-email"
                      type="email"
                      required
                      value={addEmail}
                      onChange={(e) => setAddEmail(e.target.value)}
                      placeholder="colleague@example.com"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="member-role">Role</Label>
                    <select
                      id="member-role"
                      value={addRole}
                      onChange={(e) => setAddRole(e.target.value as MembershipRole)}
                      className="flex h-9 w-full rounded-md border border-[#263042] bg-[#0c0f14] px-3 text-sm text-[#eef2f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f59e0b]/70"
                    >
                      {ROLES.map((role) => (
                        <option key={role} value={role}>
                          {role}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Button type="submit" disabled={submitting}>
                    <UserPlus className="h-4 w-4" />
                    {submitting ? 'Adding...' : 'Add member'}
                  </Button>
                </form>
              </CardContent>
            </Card>

            {error && (
              <div
                role="alert"
                className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-4 py-3 text-sm text-[#fecdd3]"
              >
                {error}
              </div>
            )}

            <Card>
              <CardHeader>
                <CardTitle>Workspace Members ({members.length})</CardTitle>
                <CardDescription>
                  Concurrent last-owner protection is enforced transactionally in PostgreSQL.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {loading ? (
                  <p className="text-sm text-[#94a3b8]">Loading members...</p>
                ) : members.length === 0 ? (
                  <p className="text-sm text-[#94a3b8]">No members found.</p>
                ) : (
                  <div className="space-y-2">
                    {members.map((member) => (
                      <div
                        key={member.id}
                        className="flex flex-col gap-3 rounded-md border border-[#263042] bg-[#121720] p-3 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <p className="truncate text-sm font-medium text-[#eef2f7]">
                              {member.email}
                            </p>
                            {member.userId === user.id && <Badge variant="neutral">You</Badge>}
                          </div>
                          <p className="font-mono-tech text-[11px] text-[#94a3b8]">
                            {member.userId}
                          </p>
                        </div>

                        <div className="flex items-center gap-2">
                          <select
                            aria-label={`Role for ${member.email}`}
                            value={member.role}
                            onChange={(e) =>
                              void handleRoleChange(member.userId, e.target.value as MembershipRole)
                            }
                            className="h-8 rounded-md border border-[#263042] bg-[#0c0f14] px-2 text-xs text-[#eef2f7]"
                          >
                            {ROLES.map((role) => (
                              <option key={role} value={role}>
                                {role}
                              </option>
                            ))}
                          </select>
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={`Remove ${member.email}`}
                            onClick={() => void handleRemove(member.userId)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Remove
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </AppShell>
  );
}
