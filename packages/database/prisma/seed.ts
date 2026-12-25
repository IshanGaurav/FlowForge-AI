import { createPrismaClient } from '../src/client';
import { loadDatabaseEnv } from '../src/env';
import { MembershipRole } from '../src/generated/prisma/client';
import {
  assertDevSeedAllowed,
  isArgon2idHashFormat,
  UNUSABLE_PASSWORD_HASH_SENTINEL,
} from '../src/seed-security';

loadDatabaseEnv();

const DEV_WORKSPACE_SLUG = 'flowforge-dev';
const DEV_WORKSPACE_NAME = 'FlowForge Development Workspace';
const DEV_USER_EMAIL = 'dev-owner@flowforge.local';

// Guardrail: ensure the seed sentinel can never accidentally satisfy Phase 3 Argon2id checks.
if (isArgon2idHashFormat(UNUSABLE_PASSWORD_HASH_SENTINEL)) {
  throw new Error('Development seed sentinel must never match Argon2id hash format.');
}

async function seed(): Promise<void> {
  // Fail closed outside development/test before opening any database connection.
  assertDevSeedAllowed(process.env);

  const prisma = createPrismaClient(process.env.DATABASE_URL);

  try {
    const workspace = await prisma.workspace.upsert({
      where: { slug: DEV_WORKSPACE_SLUG },
      update: { name: DEV_WORKSPACE_NAME },
      create: {
        name: DEV_WORKSPACE_NAME,
        slug: DEV_WORKSPACE_SLUG,
      },
    });

    // Update passwordHash to the locked sentinel only if migrating from the legacy Phase 2
    // placeholder string, while never overwriting an explicit real hash set later in dev.
    const existingUser = await prisma.user.findUnique({
      where: { email: DEV_USER_EMAIL },
      select: { id: true, passwordHash: true },
    });

    const user =
      existingUser === null
        ? await prisma.user.create({
            data: {
              email: DEV_USER_EMAIL,
              passwordHash: UNUSABLE_PASSWORD_HASH_SENTINEL,
            },
          })
        : existingUser.passwordHash === 'phase2-dev-seed-auth-not-implemented'
          ? await prisma.user.update({
              where: { id: existingUser.id },
              data: { passwordHash: UNUSABLE_PASSWORD_HASH_SENTINEL },
            })
          : existingUser;

    const membership = await prisma.membership.upsert({
      where: {
        workspaceId_userId: {
          workspaceId: workspace.id,
          userId: user.id,
        },
      },
      update: {
        role: MembershipRole.OWNER,
      },
      create: {
        workspaceId: workspace.id,
        userId: user.id,
        role: MembershipRole.OWNER,
      },
    });

    console.info(
      JSON.stringify({
        event: 'database_seed_completed',
        workspaceSlug: workspace.slug,
        userEmail: DEV_USER_EMAIL,
        membershipRole: membership.role,
        accountLocked: true,
      }),
    );
  } finally {
    await prisma.$disconnect();
  }
}

seed().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown seed error';
  console.error('Database seed failed:', message);
  process.exit(1);
});
