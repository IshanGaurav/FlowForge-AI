import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadWorkspaceEnv } from '@flowforge/test-utils';
import { FORCE_FAILURE_SENTINEL } from '../smoke-processor';
import { runQueueSmokeTest } from '../smoke-test';

describe('BullMQ <-> Valkey smoke test (integration)', () => {
  it('enqueues, consumes, verifies deterministic result, and cleans up', async () => {
    loadWorkspaceEnv();
    const valkeyUrl = process.env.VALKEY_URL;
    if (!valkeyUrl) {
      throw new Error('VALKEY_URL must be configured for integration tests');
    }

    const isolatedQueue = `flowforge-smoke-it-${randomUUID().slice(0, 8)}`;
    const outcome = await runQueueSmokeTest({
      valkeyUrl,
      queueName: isolatedQueue,
      message: 'integration-smoke-verification',
      timeoutMs: 10000,
      cleanupQueue: true,
    });

    expect(outcome.actualChecksum).toBe(outcome.expectedChecksum);
    expect(outcome.result.processedMessage).toBe('INTEGRATION-SMOKE-VERIFICATION');
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('observes deterministic worker job failures and closes resources cleanly', async () => {
    loadWorkspaceEnv();
    const valkeyUrl = process.env.VALKEY_URL;
    if (!valkeyUrl) {
      throw new Error('VALKEY_URL must be configured for integration tests');
    }

    const isolatedQueue = `flowforge-smoke-fail-${randomUUID().slice(0, 8)}`;
    await expect(
      runQueueSmokeTest({
        valkeyUrl,
        queueName: isolatedQueue,
        message: FORCE_FAILURE_SENTINEL,
        timeoutMs: 10000,
        cleanupQueue: true,
      }),
    ).rejects.toThrow('intentionally failed');
  });
});
