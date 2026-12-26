import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@flowforge/contracts';
import { createPrismaClient, type Prisma, type PrismaClient } from '@flowforge/database';
import { createLogger } from '@flowforge/telemetry';
import { createTestEmail, loadWorkspaceEnv } from '@flowforge/test-utils';
import { ScheduleTriggerService } from '../services/schedule-trigger.service';

describe('Phase 6 Durable UTC Cron Schedule Triggers (integration)', () => {
  const logger = createLogger({ service: 'phase6-sched-it', level: 'silent' });
  let prisma: PrismaClient;
  let workspaceId: string;
  let userId: string;
  let workflowId: string;
  let versionId: string;
  let archivedWorkflowId: string;
  let archivedVersionId: string;

  const schedDef: WorkflowDefinition = {
    schemaVersion: 1,
    nodes: [
      { id: 'sched', type: 'scheduleTrigger', config: { cron: '* * * * *', timeZone: 'UTC' } },
      { id: 'tx', type: 'transform', config: { fields: { at: '$input.scheduledFor' } } },
      { id: 'end', type: 'output', config: { label: 'report' } },
    ],
    edges: [
      { from: 'sched', to: 'tx', port: 'default' },
      { from: 'tx', to: 'end', port: 'default' },
    ],
  };

  beforeAll(async () => {
    loadWorkspaceEnv();
    prisma = createPrismaClient(process.env.DATABASE_URL);

    const user = await prisma.user.create({
      data: { email: createTestEmail('p6-sched'), passwordHash: 'DISABLED_TEST_HASH' },
    });
    const ws = await prisma.workspace.create({
      data: { name: 'Schedule IT WS', slug: `p6-sched-${randomUUID().slice(0, 8)}` },
    });
    await prisma.membership.create({
      data: { workspaceId: ws.id, userId: user.id, role: 'OWNER' },
    });
    userId = user.id;
    workspaceId = ws.id;

    const wf = await prisma.workflow.create({
      data: {
        workspaceId,
        name: 'Scheduled Report',
        draftDefinition: schedDef as unknown as Prisma.InputJsonValue,
        draftRevision: 1,
        createdByUserId: userId,
      },
    });
    const ver = await prisma.workflowVersion.create({
      data: {
        workspaceId,
        workflowId: wf.id,
        version: 1,
        definition: schedDef as unknown as Prisma.InputJsonValue,
        digest: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        publishedByUserId: userId,
      },
    });
    await prisma.workflow.update({ where: { id: wf.id }, data: { activeVersionId: ver.id } });
    workflowId = wf.id;
    versionId = ver.id;

    const archWf = await prisma.workflow.create({
      data: {
        workspaceId,
        name: 'Archived Scheduled WF',
        draftDefinition: schedDef as unknown as Prisma.InputJsonValue,
        draftRevision: 1,
        createdByUserId: userId,
        archivedAt: new Date(),
      },
    });
    const archVer = await prisma.workflowVersion.create({
      data: {
        workspaceId,
        workflowId: archWf.id,
        version: 1,
        definition: schedDef as unknown as Prisma.InputJsonValue,
        digest: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        publishedByUserId: userId,
      },
    });
    archivedWorkflowId = archWf.id;
    archivedVersionId = archVer.id;
  });

  afterAll(async () => {
    await prisma.workflowRun.deleteMany({ where: { workspaceId } });
    await prisma.trigger.deleteMany({ where: { workspaceId } });
    await prisma.workflow.updateMany({ where: { workspaceId }, data: { activeVersionId: null } });
    await prisma.workflow.deleteMany({ where: { workspaceId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('deduplicates concurrent schedulers, enforces bounded catch-up, and auto-disables archived workflows', async () => {
    const pastDue = new Date(Date.now() - 10 * 60_000); // 10 minutes ago -> 10+ missed slots

    const trigger = await prisma.trigger.create({
      data: {
        workspaceId,
        workflowId,
        workflowVersionId: versionId,
        type: 'SCHEDULE',
        name: 'Every Minute Bounded',
        enabled: true,
        timeZone: 'UTC',
        nextDueAt: pastDue,
        config: {
          cron: '* * * * *',
          timeZone: 'UTC',
          maxCatchUp: 1, // at most 2 runs (1 + catchUp)
          defaultInput: { reportKind: 'daily' },
        },
      },
    });

    const archTrigger = await prisma.trigger.create({
      data: {
        workspaceId,
        workflowId: archivedWorkflowId,
        workflowVersionId: archivedVersionId,
        type: 'SCHEDULE',
        name: 'Archived Trigger',
        enabled: true,
        timeZone: 'UTC',
        nextDueAt: pastDue,
        config: { cron: '* * * * *', timeZone: 'UTC', maxCatchUp: 1, defaultInput: {} },
      },
    });

    const s1 = new ScheduleTriggerService({ prisma, logger });
    const s2 = new ScheduleTriggerService({ prisma, logger });

    const [r1, r2] = await Promise.all([s1.processDueSchedules(10), s2.processDueSchedules(10)]);
    const totalCreated = r1.createdRuns + r2.createdRuns;

    expect(totalCreated).toBe(2);

    const runs = await prisma.workflowRun.findMany({
      where: { workspaceId, triggerId: trigger.id },
    });
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.triggerType === 'SCHEDULE')).toBe(true);
    expect(runs.every((r) => r.workflowVersionId === versionId)).toBe(true);
    expect(runs.every((r) => r.actorType === 'SYSTEM_SCHEDULE')).toBe(true);

    const updatedTrigger = await prisma.trigger.findUniqueOrThrow({ where: { id: trigger.id } });
    expect(updatedTrigger.skippedCount).toBeGreaterThanOrEqual(8);
    expect(updatedTrigger.nextDueAt!.getTime()).toBeGreaterThan(Date.now() - 1000);

    const updatedArchTrigger = await prisma.trigger.findUniqueOrThrow({
      where: { id: archTrigger.id },
    });
    expect(updatedArchTrigger.enabled).toBe(false);
  });
});
