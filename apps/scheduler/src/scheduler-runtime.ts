import type { DependencyHealth } from '@flowforge/contracts';
import type { Logger } from '@flowforge/telemetry';

export type SchedulerLifecycleState = 'idle' | 'running' | 'stopped';

export interface SchedulerStatus {
  readonly state: SchedulerLifecycleState;
  readonly startedAt: string | null;
  readonly capabilitiesImplemented: readonly string[];
  readonly plannedCapabilities: readonly string[];
}

export interface SchedulerRuntimeDependencies {
  readonly heartbeatIntervalMs: number;
  readonly logger: Logger;
  readonly checkDatabase: () => Promise<DependencyHealth>;
  readonly checkValkey: () => Promise<DependencyHealth>;
  readonly closeConnections: () => Promise<void>;
}

const IMPLEMENTED_CAPABILITIES = [
  'config-validation',
  'db-connectivity',
  'valkey-connectivity',
  'graceful-lifecycle',
] as const;

const PLANNED_CAPABILITIES = [
  'transactional-outbox-dispatch',
  'scheduled-workflow-triggers',
  'expired-lease-recovery',
  'retry-scheduling',
  'reconciliation',
] as const;

/**
 * Independent scheduler process foundation.
 * Phase 2 implements validated startup, dependency checks, periodic heartbeat,
 * and graceful shutdown. Outbox dispatch, scheduled triggers, lease recovery,
 * retry scheduling, and reconciliation are planned for subsequent phases.
 */
export class SchedulerRuntime {
  private state: SchedulerLifecycleState = 'idle';
  private startedAt: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SchedulerRuntimeDependencies) {}

  async start(): Promise<void> {
    if (this.state === 'running') {
      return;
    }

    const [dbHealth, valkeyHealth] = await Promise.all([
      this.deps.checkDatabase(),
      this.deps.checkValkey(),
    ]);

    if (dbHealth.status !== 'up' || valkeyHealth.status !== 'up') {
      await this.deps.closeConnections();
      this.state = 'stopped';
      throw new Error(
        `Scheduler failed dependency checks (postgres=${dbHealth.status}, valkey=${valkeyHealth.status})`,
      );
    }

    this.state = 'running';
    this.startedAt = new Date().toISOString();

    this.heartbeatTimer = setInterval(() => {
      void this.runHeartbeatTick();
    }, this.deps.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();

    this.deps.logger.info(
      {
        event: 'scheduler_started',
        heartbeatIntervalMs: this.deps.heartbeatIntervalMs,
        capabilitiesImplemented: IMPLEMENTED_CAPABILITIES,
        plannedCapabilities: PLANNED_CAPABILITIES,
      },
      'FlowForge AI scheduler foundation is running',
    );
  }

  private async runHeartbeatTick(): Promise<void> {
    const [dbHealth, valkeyHealth] = await Promise.all([
      this.deps.checkDatabase(),
      this.deps.checkValkey(),
    ]);

    this.deps.logger.info(
      {
        event: 'scheduler_heartbeat',
        postgres: dbHealth.status,
        valkey: valkeyHealth.status,
      },
      'Scheduler foundation heartbeat',
    );
  }

  getStatus(): SchedulerStatus {
    return {
      state: this.state,
      startedAt: this.startedAt,
      capabilitiesImplemented: IMPLEMENTED_CAPABILITIES,
      plannedCapabilities: PLANNED_CAPABILITIES,
    };
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }

    await this.deps.closeConnections();
    this.state = 'stopped';

    this.deps.logger.info({ event: 'scheduler_stopped' }, 'FlowForge AI scheduler stopped cleanly');
  }
}
