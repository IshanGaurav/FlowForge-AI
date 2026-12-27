import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@flowforge/telemetry';
import { SchedulerRuntime } from '../scheduler-runtime';

describe('SchedulerRuntime (unit)', () => {
  it('starts cleanly when dependencies are up and stops cleanly', async () => {
    const closeConnections = vi.fn().mockResolvedValue(undefined);
    const runtime = new SchedulerRuntime({
      heartbeatIntervalMs: 60000,
      logger: createLogger({ service: 'scheduler-test', level: 'silent' }),
      checkDatabase: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 2 }),
      checkValkey: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      closeConnections,
    });

    expect(runtime.getStatus().state).toBe('idle');
    await runtime.start();
    const runningStatus = runtime.getStatus();
    expect(runningStatus.state).toBe('running');
    expect(runningStatus.startedAt).not.toBeNull();
    expect(runningStatus.capabilitiesImplemented).toContain('transactional-outbox-dispatch');
    expect(runningStatus.capabilitiesImplemented).toContain('scheduled-workflow-triggers');
    expect(runningStatus.capabilitiesImplemented).toContain('external-effect-reconciliation');
    expect(runningStatus.capabilitiesImplemented).toContain('human-approval-timeouts');
    expect(runningStatus.plannedCapabilities).toEqual([]);

    await runtime.stop();
    expect(runtime.getStatus().state).toBe('stopped');
    expect(closeConnections).toHaveBeenCalledTimes(1);
  });

  it('fails startup and closes connections if a required dependency is down', async () => {
    const closeConnections = vi.fn().mockResolvedValue(undefined);
    const runtime = new SchedulerRuntime({
      heartbeatIntervalMs: 60000,
      logger: createLogger({ service: 'scheduler-test', level: 'silent' }),
      checkDatabase: vi.fn().mockResolvedValue({ status: 'down', message: 'db down' }),
      checkValkey: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      closeConnections,
    });

    await expect(runtime.start()).rejects.toThrow('postgres=down');
    expect(runtime.getStatus().state).toBe('stopped');
    expect(closeConnections).toHaveBeenCalledTimes(1);
  });
});
