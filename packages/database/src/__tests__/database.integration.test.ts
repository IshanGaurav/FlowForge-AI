import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEmail, createTestSlug, loadWorkspaceEnv } from '@flowforge/test-utils';
import {
  checkDatabaseHealth,
  createPrismaClient,
  MembershipRole,
  Prisma,
  type PrismaClient,
} from '../index';

describe('PostgreSQL database foundation (integration)', () => {
  let prisma: PrismaClient;
  const createdUserIds: string[] = [];
  const createdWorkspaceIds: string[] = [];

  beforeAll(() => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL);
  });

  afterAll(async () => {
    if (createdWorkspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: createdWorkspaceIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
  });

  it('connects to PostgreSQL and reports healthy status', async () => {
    const health = await checkDatabaseHealth(prisma, 3000);
    expect(health.status).toBe('up');
    expect(typeof health.latencyMs).toBe('number');
  });

  it('contains all initial migration tables', async () => {
    const rows = await prisma.$queryRaw<Array<{ table_name: string }>>`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `;
    const names = rows.map((row) => row.table_name);
    expect(names).toContain('users');
    expect(names).toContain('sessions');
    expect(names).toContain('workspaces');
    expect(names).toContain('memberships');
  });

  it('enforces unique workspace membership and unique session tokenHash', async () => {
    const user = await prisma.user.create({
      data: {
        email: createTestEmail('membership'),
        passwordHash: 'integration-test-hash-not-auth',
      },
    });
    createdUserIds.push(user.id);

    const workspace = await prisma.workspace.create({
      data: {
        name: 'Integration Test Workspace',
        slug: createTestSlug('ws'),
      },
    });
    createdWorkspaceIds.push(workspace.id);

    await prisma.membership.create({
      data: {
        workspaceId: workspace.id,
        userId: user.id,
        role: MembershipRole.OWNER,
      },
    });

    let membershipError: unknown;
    try {
      await prisma.membership.create({
        data: {
          workspaceId: workspace.id,
          userId: user.id,
          role: MembershipRole.EDITOR,
        },
      });
    } catch (error) {
      membershipError = error;
    }

    expect(membershipError).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((membershipError as Prisma.PrismaClientKnownRequestError).code).toBe('P2002');

    const tokenHash = `test-token-hash-${workspace.slug}`;
    await prisma.session.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    let sessionError: unknown;
    try {
      await prisma.session.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    } catch (error) {
      sessionError = error;
    }

    expect(sessionError).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((sessionError as Prisma.PrismaClientKnownRequestError).code).toBe('P2002');
  });
});
