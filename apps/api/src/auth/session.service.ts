import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { CookieOptions, Response } from 'express';
import type { Prisma, PrismaClient } from '@flowforge/database';
import { ApiConfigService } from '../config/api-config.service';
import { DatabaseService } from '../infrastructure/database/database.service';
import type { AuthenticatedContext } from './auth.types';

type DbClient = PrismaClient | Prisma.TransactionClient;

export interface IssuedSession {
  readonly id: string;
  readonly rawToken: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

@Injectable()
export class SessionService {
  constructor(
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  get cookieName(): string {
    return this.config.sessionCookieName;
  }

  private getCookieOptions(expiresAt?: Date): CookieOptions {
    return {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.sessionCookieSecure,
      path: '/',
      ...(expiresAt ? { expires: expiresAt } : {}),
    };
  }

  setSessionCookie(res: Response, session: IssuedSession): void {
    res.cookie(this.cookieName, session.rawToken, this.getCookieOptions(session.expiresAt));
  }

  clearSessionCookie(res: Response): void {
    res.clearCookie(this.cookieName, this.getCookieOptions());
  }

  async createSession(
    userId: string,
    db: DbClient = this.database.getClient(),
  ): Promise<IssuedSession> {
    // 256 bits of CSPRNG entropy; only its SHA-256 hash is persisted in PostgreSQL.
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = hashSessionToken(rawToken);
    const expiresAt = new Date(Date.now() + this.config.sessionTtlMs);

    const created = await db.session.create({
      data: {
        userId,
        tokenHash,
        expiresAt,
      },
      select: {
        id: true,
        expiresAt: true,
      },
    });

    return {
      id: created.id,
      rawToken,
      tokenHash,
      expiresAt: created.expiresAt,
    };
  }

  async validateSessionToken(rawToken: string | undefined): Promise<AuthenticatedContext | null> {
    if (!rawToken || rawToken.length < 32 || rawToken.length > 256) {
      return null;
    }

    const tokenHash = hashSessionToken(rawToken);
    const now = new Date();

    const session = await this.database.getClient().session.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        userId: true,
        tokenHash: true,
        expiresAt: true,
        revokedAt: true,
        user: {
          select: {
            id: true,
            email: true,
          },
        },
      },
    });

    if (!session || session.revokedAt !== null || session.expiresAt <= now) {
      return null;
    }

    return {
      userId: session.user.id,
      email: session.user.email,
      sessionId: session.id,
      sessionTokenHash: session.tokenHash,
      sessionExpiresAt: session.expiresAt,
    };
  }

  async revokeByRawToken(rawToken: string | undefined): Promise<void> {
    if (!rawToken || rawToken.length < 32 || rawToken.length > 256) {
      return;
    }

    const tokenHash = hashSessionToken(rawToken);
    await this.database.getClient().session.updateMany({
      where: {
        tokenHash,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
  }

  async revokeById(sessionId: string): Promise<void> {
    await this.database.getClient().session.updateMany({
      where: {
        id: sessionId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
  }
}
