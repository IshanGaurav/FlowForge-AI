import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import type { DependencyHealth } from '@flowforge/contracts';
import { ApiConfigService } from '../../config/api-config.service';

@Injectable()
export class ValkeyService implements OnModuleDestroy {
  private readonly client: Redis;
  private connectPromise: Promise<Redis> | null = null;

  constructor(@Inject(ApiConfigService) private readonly config: ApiConfigService) {
    this.client = new Redis(this.config.valkeyUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: this.config.healthCheckTimeoutMs,
      commandTimeout: this.config.healthCheckTimeoutMs,
      retryStrategy: () => null,
    });

    // Prevent unhandled 'error' events from crashing the API process when Valkey is down.
    this.client.on('error', () => {
      // Readiness endpoint reports sanitized dependency status.
    });
  }

  getClient(): Redis {
    return this.client;
  }

  /**
   * Coalesces concurrent connection attempts and waits until the underlying ioredis
   * socket reaches `'ready'`. Prevents transient `'connecting'`/`'close'` race failures
   * while still failing closed quickly when Valkey is genuinely unreachable.
   */
  async ensureConnected(): Promise<Redis> {
    if (this.client.status === 'ready') {
      return this.client;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    const timeoutMs = this.config.healthCheckTimeoutMs;
    const promise = new Promise<Redis>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.client.off('ready', onReady);
        this.client.off('error', onError);
        this.client.off('close', onClose);
        this.client.off('end', onEnd);
      };

      const succeed = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.client);
      };

      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error('Valkey connection failed'));
      };

      const onReady = (): void => succeed();
      const onError = (err: unknown): void => fail(err);
      const onClose = (): void => fail(new Error('Valkey connection closed before ready'));
      const onEnd = (): void => fail(new Error('Valkey connection ended before ready'));

      timer = setTimeout(() => {
        fail(new Error('Valkey connection timed out'));
      }, timeoutMs);
      timer.unref?.();

      this.client.once('ready', onReady);
      this.client.once('error', onError);
      this.client.once('close', onClose);
      this.client.once('end', onEnd);

      const status = this.client.status;
      if (status === 'wait' || status === 'end' || status === 'close') {
        void this.client.connect().catch((err: unknown) => {
          // If connect() rejects because socket is already connecting, wait for ready/error.
          if (this.client.status === 'connecting' || this.client.status === 'connect') {
            return;
          }
          fail(err);
        });
      }
    }).finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null;
      }
    });

    this.connectPromise = promise;
    return promise;
  }

  async checkHealth(): Promise<DependencyHealth> {
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;

    try {
      const checkPromise = (async () => {
        const client = await this.ensureConnected();
        const reply = await client.ping();
        if (reply !== 'PONG') {
          throw new Error('Unexpected Valkey PING reply');
        }
      })();

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Valkey health check timed out'));
        }, this.config.healthCheckTimeoutMs);
        timer.unref?.();
      });

      await Promise.race([checkPromise, timeoutPromise]);

      return {
        status: 'up',
        latencyMs: Date.now() - startedAt,
      };
    } catch {
      return {
        status: 'down',
        latencyMs: Date.now() - startedAt,
        message: 'Valkey is unreachable or timed out',
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.connectPromise = null;
    this.client.disconnect();
  }
}
