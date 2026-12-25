import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { DependencyHealth } from '@flowforge/contracts';
import { PrismaClient } from './generated/prisma/client';

let singletonClient: PrismaClient | undefined;
const clientPools = new WeakMap<PrismaClient, Pool>();

/**
 * Creates a Prisma 7 client backed by the `@prisma/adapter-pg` driver adapter.
 * Manages the underlying `pg.Pool` so `disconnectPrismaClientInstance()` closes
 * pool sockets cleanly on shutdown and in tests.
 */
export function createPrismaClient(databaseUrl?: string): PrismaClient {
  const connectionString = databaseUrl ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to initialize PrismaClient');
  }

  const pool = new Pool({ connectionString });
  const adapter = new PrismaPg(pool);
  const client = new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });

  clientPools.set(client, pool);

  // Ensure `$disconnect()` also closes the owned pg.Pool cleanly so NestJS, worker,
  // scheduler, and Vitest never leak open TCP sockets.
  const originalDisconnect = client.$disconnect.bind(client);
  client.$disconnect = async (): Promise<void> => {
    try {
      await originalDisconnect();
    } finally {
      const ownedPool = clientPools.get(client);
      if (ownedPool) {
        clientPools.delete(client);
        await ownedPool.end();
      }
    }
  };

  return client;
}

export function getPrismaClient(databaseUrl?: string): PrismaClient {
  if (!singletonClient) {
    singletonClient = createPrismaClient(databaseUrl);
  }
  return singletonClient;
}

export async function disconnectPrismaClient(): Promise<void> {
  if (singletonClient) {
    await singletonClient.$disconnect();
    singletonClient = undefined;
  }
}

/**
 * Checks PostgreSQL connectivity with a bounded timeout and returns a sanitized
 * health object that never exposes connection strings, credentials, or stack traces.
 */
export async function checkDatabaseHealth(
  client: PrismaClient,
  timeoutMs = 2000,
): Promise<DependencyHealth> {
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;

  try {
    const queryPromise = client.$queryRawUnsafe('SELECT 1');
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Database health check timed out'));
      }, timeoutMs);
      timer.unref?.();
    });

    await Promise.race([queryPromise, timeoutPromise]);

    return {
      status: 'up',
      latencyMs: Date.now() - startedAt,
    };
  } catch {
    return {
      status: 'down',
      latencyMs: Date.now() - startedAt,
      message: 'PostgreSQL is unreachable or timed out',
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
