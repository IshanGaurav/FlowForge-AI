import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import type { DependencyHealth } from '@flowforge/contracts';
import { ApiConfigService } from '../../config/api-config.service';

@Injectable()
export class ValkeyService implements OnModuleDestroy {
  private readonly client: Redis;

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

  async ensureConnected(): Promise<Redis> {
    if (this.client.status === 'wait' || this.client.status === 'end') {
      await this.client.connect();
    }
    return this.client;
  }

  async checkHealth(): Promise<DependencyHealth> {
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;

    try {
      const checkPromise = (async () => {
        if (this.client.status === 'wait' || this.client.status === 'end') {
          await this.client.connect();
        }
        const reply = await this.client.ping();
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
    this.client.disconnect();
  }
}
