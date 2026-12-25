import type { Request } from 'express';
import type { MembershipRole } from '@flowforge/contracts';

export interface AuthenticatedContext {
  readonly userId: string;
  readonly email: string;
  readonly sessionId: string;
  readonly sessionTokenHash: string;
  readonly sessionExpiresAt: Date;
}

export interface WorkspaceMembershipContext {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: MembershipRole;
}

export interface AuthenticatedRequest extends Request {
  requestId?: string;
  auth?: AuthenticatedContext;
  workspaceMembership?: WorkspaceMembershipContext;
}
