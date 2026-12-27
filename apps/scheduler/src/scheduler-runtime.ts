import type { DependencyHealth } from '@flowforge/contracts';
import { sanitizeErrorMessage, type Logger } from '@flowforge/telemetry';

export type SchedulerLifecycleState = 'idle' | 'running' | 'stopped';

export interface SchedulerStatus {
  readonly state: SchedulerLifecycleState;
  readonly startedAt: string | null;
  readonly capabilitiesImplemented: readonly string[];
  readonly plannedCapabilities: readonly string[];
}

export interface SchedulerRuntimeDependencies {
  readonly heartbeatIntervalMs: number;
  readonly outboxPollIntervalMs?: number;
  readonly recoveryIntervalMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly schedulePollIntervalMs?: number;
  readonly logger: Logger;
  readonly checkDatabase: () => Promise<DependencyHealth>;
  readonly checkValkey: () => Promise<DependencyHealth>;
  readonly dispatchOutboxTick?: () => Promise<void>;
  readonly recoveryTick?: () => Promise<void>;
  readonly reconcileTick?: () => Promise<void>;
  readonly scheduleTick?: () => Promise<void>;
  readonly closeConnections: () => Promise<void>;
}

const IMPLEMENTED_CAPABILITIES = [
  'config-validation',
  'db-connectivity',
  'valkey-connectivity',
  'graceful-lifecycle',
  'transactional-outbox-dispatch',
  'expired-claim-recovery',
  'expired-lease-recovery',
  'retry-scheduling',
  'queue-to-db-reconciliation',
  'scheduled-workflow-triggers',
  'external-effect-reconciliation',
  'human-approval-timeouts',
] as const;

const PLANNED_CAPABILITIES = [] as const;

/**
 * Independent scheduler & reconciler process.
 * Orchestrates transactional outbox dispatch, due-retry promotion, expired
 * claim/lease recovery, and queue-to-DB reconciliation with non-overlapping loops.
 */
export class SchedulerRuntime {
  private state: SchedulerLifecycleState = 'idle';
  private startedAt: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private outboxTimer: NodeJS.Timeout | undefined;
  private recoveryTimer: NodeJS.Timeout | undefined;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private scheduleTimer: NodeJS.Timeout | undefined;
  private outboxRunning = false;
  private recoveryRunning = false;
  private reconcileRunning = false;
  private scheduleRunning = false;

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

    if (this.deps.dispatchOutboxTick) {
      const interval = this.deps.outboxPollIntervalMs ?? 250;
      this.outboxTimer = setInterval(() => {
        void this.runOutboxLoop();
      }, interval);
      this.outboxTimer.unref?.();
    }

    if (this.deps.recoveryTick) {
      const interval = this.deps.recoveryIntervalMs ?? 2000;
      this.recoveryTimer = setInterval(() => {
        void this.runRecoveryLoop();
      }, interval);
      this.recoveryTimer.unref?.();
    }

    if (this.deps.reconcileTick) {
      const interval = this.deps.reconcileIntervalMs ?? 5000;
      this.reconcileTimer = setInterval(() => {
        void this.runReconcileLoop();
      }, interval);
      this.reconcileTimer.unref?.();
    }

    if (this.deps.scheduleTick) {
      const interval = this.deps.schedulePollIntervalMs ?? 1000;
      this.scheduleTimer = setInterval(() => {
        void this.runScheduleLoop();
      }, interval);
      this.scheduleTimer.unref?.();
    }

    this.deps.logger.info(
      {
        event: 'scheduler_started',
        heartbeatIntervalMs: this.deps.heartbeatIntervalMs,
        outboxPollIntervalMs: this.deps.outboxPollIntervalMs,
        recoveryIntervalMs: this.deps.recoveryIntervalMs,
        reconcileIntervalMs: this.deps.reconcileIntervalMs,
        capabilitiesImplemented: IMPLEMENTED_CAPABILITIES,
        plannedCapabilities: PLANNED_CAPABILITIES,
      },
      'FlowForge AI scheduler & reconciler is running',
    );
  }

  private async runOutboxLoop(): Promise<void> {
    if (this.outboxRunning || this.state !== 'running' || !this.deps.dispatchOutboxTick) {
      return;
    }
    this.outboxRunning = true;
    try {
      await this.deps.dispatchOutboxTick();
    } catch (error) {
      this.deps.logger.warn(
        { event: 'scheduler_outbox_tick_error', errorMessage: sanitizeErrorMessage(error) },
        'Outbox dispatch tick failed',
      );
    } finally {
      this.outboxRunning = false;
    }
  }

  private async runRecoveryLoop(): Promise<void> {
    if (this.recoveryRunning || this.state !== 'running' || !this.deps.recoveryTick) {
      return;
    }
    this.recoveryRunning = true;
    try {
      await this.deps.recoveryTick();
    } catch (error) {
      this.deps.logger.warn(
        { event: 'scheduler_recovery_tick_error', errorMessage: sanitizeErrorMessage(error) },
        'Recovery tick failed',
      );
    } finally {
      this.recoveryRunning = false;
    }
  }

  private async runReconcileLoop(): Promise<void> {
    if (this.reconcileRunning || this.state !== 'running' || !this.deps.reconcileTick) {
      return;
    }
    this.reconcileRunning = true;
    try {
      await this.deps.reconcileTick();
    } catch (error) {
      this.deps.logger.warn(
        { event: 'scheduler_reconcile_tick_error', errorMessage: sanitizeErrorMessage(error) },
        'Reconciliation tick failed',
      );
    } finally {
      this.reconcileRunning = false;
    }
  }

  private async runScheduleLoop(): Promise<void> {
    if (this.scheduleRunning || this.state !== 'running' || !this.deps.scheduleTick) {
      return;
    }
    this.scheduleRunning = true;
    try {
      await this.deps.scheduleTick();
    } catch (error) {
      this.deps.logger.warn(
        { event: 'scheduler_schedule_tick_error', errorMessage: sanitizeErrorMessage(error) },
        'Schedule trigger tick failed',
      );
    } finally {
      this.scheduleRunning = false;
    }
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
      'Scheduler heartbeat',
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
    this.state = 'stopped';

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = undefined;
    }
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }

    await this.deps.closeConnections();
    this.deps.logger.info({ event: 'scheduler_stopped' }, 'FlowForge AI scheduler stopped cleanly');
  }
}
