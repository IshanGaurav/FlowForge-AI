import Redis from 'ioredis';

/**
 * Creates a BullMQ-compatible ioredis connection targeting Valkey.
 * BullMQ requires `maxRetriesPerRequest: null` on blocking worker connections.
 */
export function createValkeyConnection(valkeyUrl: string): Redis {
  const client = new Redis(valkeyUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });

  client.on('error', () => {
    // Callers handle readiness/timeout failures with sanitized diagnostics.
  });

  return client;
}
