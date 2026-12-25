import { randomBytes } from 'node:crypto';
import { ConflictException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Response } from 'express';
import { type AuthMeResponse, type LoginRequest, type RegisterRequest } from '@flowforge/contracts';
import { MembershipRole, Prisma } from '@flowforge/database';
import { AuditService } from '../audit/audit.service';
import { ApiConfigService } from '../config/api-config.service';
import { DatabaseService } from '../infrastructure/database/database.service';
import type { AuthenticatedContext } from './auth.types';
import { CsrfService } from './csrf.service';
import { PasswordService } from './password.service';
import { RateLimitService } from './rate-limit.service';
import { SessionService } from './session.service';

export function buildWorkspaceSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const suffix = randomBytes(4).toString('hex');
  const prefix = base.length >= 3 ? base : 'workspace';
  return `${prefix}-${suffix}`.slice(0, 63);
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(PasswordService) private readonly passwordService: PasswordService,
    @Inject(SessionService) private readonly sessionService: SessionService,
    @Inject(CsrfService) private readonly csrfService: CsrfService,
    @Inject(RateLimitService) private readonly rateLimitService: RateLimitService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  async register(
    input: RegisterRequest,
    clientIp: string,
    previousRawToken: string | undefined,
    res: Response,
  ): Promise<AuthMeResponse> {
    await this.rateLimitService.enforce(
      {
        scope: 'register_ip',
        identifier: clientIp,
        limit: this.config.authRegisterMaxAttemptsPerIp,
        windowSeconds: this.config.authRateLimitWindowSeconds,
      },
      res,
    );

    const passwordHash = await this.passwordService.hashPassword(input.password);
    const localPart = input.email.split('@')[0] ?? 'developer';
    const initialWorkspaceName = input.workspaceName ?? `${localPart.slice(0, 40)}'s Workspace`;
    const initialWorkspaceSlug = buildWorkspaceSlug(initialWorkspaceName);

    let result;
    try {
      result = await this.database.getClient().$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email: input.email,
            passwordHash,
          },
          select: {
            id: true,
            email: true,
            createdAt: true,
          },
        });

        const workspace = await tx.workspace.create({
          data: {
            name: initialWorkspaceName,
            slug: initialWorkspaceSlug,
          },
          select: {
            id: true,
            name: true,
            slug: true,
            createdAt: true,
          },
        });

        await tx.membership.create({
          data: {
            workspaceId: workspace.id,
            userId: user.id,
            role: MembershipRole.OWNER,
          },
        });

        await this.auditService.record(tx, {
          workspaceId: workspace.id,
          actorUserId: user.id,
          action: 'workspace.created',
          resourceType: 'workspace',
          resourceId: workspace.id,
          metadata: { source: 'registration', slug: workspace.slug },
        });

        const session = await this.sessionService.createSession(user.id, tx);
        return { user, workspace, session };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Unable to complete registration with the provided details.');
      }
      throw error;
    }

    if (previousRawToken) {
      await this.sessionService.revokeByRawToken(previousRawToken);
    }

    this.sessionService.setSessionCookie(res, result.session);

    return {
      user: {
        id: result.user.id,
        email: result.user.email,
        createdAt: result.user.createdAt.toISOString(),
      },
      workspaces: [
        {
          id: result.workspace.id,
          name: result.workspace.name,
          slug: result.workspace.slug,
          role: MembershipRole.OWNER,
          createdAt: result.workspace.createdAt.toISOString(),
        },
      ],
      csrfToken: this.csrfService.issueToken(result.session.id, result.session.tokenHash),
      sessionExpiresAt: result.session.expiresAt.toISOString(),
    };
  }

  async login(
    input: LoginRequest,
    clientIp: string,
    previousRawToken: string | undefined,
    res: Response,
  ): Promise<AuthMeResponse> {
    // Enforce IP and account rate limits BEFORE expensive Argon2id verification.
    await this.rateLimitService.enforce(
      {
        scope: 'login_ip',
        identifier: clientIp,
        limit: this.config.authLoginMaxAttemptsPerIp,
        windowSeconds: this.config.authRateLimitWindowSeconds,
      },
      res,
    );

    await this.rateLimitService.enforce(
      {
        scope: 'login_account',
        identifier: input.email,
        limit: this.config.authLoginMaxAttemptsPerAccount,
        windowSeconds: this.config.authRateLimitWindowSeconds,
      },
      res,
    );

    const user = await this.database.getClient().user.findUnique({
      where: { email: input.email },
      select: {
        id: true,
        email: true,
        passwordHash: true,
        createdAt: true,
      },
    });

    // Always execute Argon2id verify (real or dummy) to reduce timing side-channels
    // and automatically reject locked/placeholder non-Argon2id hashes.
    const valid = await this.passwordService.verifyPassword(user?.passwordHash, input.password);
    if (!user || !valid) {
      throw new UnauthorizedException('Invalid email or password.');
    }

    // Rotate session at authentication boundary: revoke any previously held session.
    if (previousRawToken) {
      await this.sessionService.revokeByRawToken(previousRawToken);
    }

    const session = await this.sessionService.createSession(user.id);
    this.sessionService.setSessionCookie(res, session);

    return this.buildMeResponse({
      userId: user.id,
      email: user.email,
      sessionId: session.id,
      sessionTokenHash: session.tokenHash,
      sessionExpiresAt: session.expiresAt,
    });
  }

  async logout(auth: AuthenticatedContext, res: Response): Promise<{ ok: true }> {
    await this.sessionService.revokeById(auth.sessionId);
    this.sessionService.clearSessionCookie(res);
    return { ok: true };
  }

  async buildMeResponse(auth: AuthenticatedContext): Promise<AuthMeResponse> {
    const prisma = this.database.getClient();
    const [user, memberships] = await Promise.all([
      prisma.user.findUnique({
        where: { id: auth.userId },
        select: {
          id: true,
          email: true,
          createdAt: true,
        },
      }),
      prisma.membership.findMany({
        where: { userId: auth.userId },
        orderBy: { createdAt: 'asc' },
        select: {
          role: true,
          workspace: {
            select: {
              id: true,
              name: true,
              slug: true,
              createdAt: true,
            },
          },
        },
      }),
    ]);

    if (!user) {
      throw new UnauthorizedException('Authentication required.');
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        createdAt: user.createdAt.toISOString(),
      },
      workspaces: memberships.map((membership) => ({
        id: membership.workspace.id,
        name: membership.workspace.name,
        slug: membership.workspace.slug,
        role: membership.role,
        createdAt: membership.workspace.createdAt.toISOString(),
      })),
      csrfToken: this.csrfService.issueToken(auth.sessionId, auth.sessionTokenHash),
      sessionExpiresAt: auth.sessionExpiresAt.toISOString(),
    };
  }
}
