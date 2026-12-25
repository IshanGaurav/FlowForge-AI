import { describe, expect, it } from 'vitest';
import { createLogger } from '@flowforge/telemetry';
import { loadWorkspaceEnv } from '@flowforge/test-utils';
import { loadSchedulerEnv } from '../config/env';
import { createLiveSchedulerRuntime } from '../main';

describe('SchedulerRuntime live connectivity (integration)', () => {
  it('starts against live PostgreSQL and Valkey and shuts down cleanly', async () => {
    loadWorkspaceEnv();
    const config = loadSchedulerEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    });
    const logger = createLogger({ service: 'scheduler-it', level: 'silent' });
    const runtime = createLiveSchedulerRuntime(config, logger);

    await runtime.start();
    expect(runtime.getStatus().state).toBe('running');

    await runtime.stop();
    expect(runtime.getStatus().state).toBe('stopped');
  });
});
