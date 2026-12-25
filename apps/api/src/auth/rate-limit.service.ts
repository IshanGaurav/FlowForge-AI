import { createHmac } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiConfigService } from '../config/api-config.service';
import { ValkeyService } from '../infrastructure/queue/valkey.service';

// Atomic fixed-window counter: increments key, sets expiration on first hit, returns {count, pttlMs}.
const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1]) * 1000
end
return { current, pttl }
`;

export interface RateLimitCheckOptions {
  readonly scope: 'login_ip' | 'login_account' | 'register_ip';
  readonly identifier: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

@Injectable()
export class RateLimitService {
  constructor(
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
  ) {}

  /**
   * Produces an opaque HMAC-hashed Valkey key so raw emails and client IPs
   * are never persisted verbatim in queue/rate-limit keys or logs.
   */
  buildKey(scope: RateLimitCheckOptions['scope'], identifier: string): string {
    const digest = createHmac('sha256', this.config.csrfSecret)
      .update(`rl:${scope}:${identifier.trim().toLowerCase()}`, 'utf8')
      .digest('hex')
      .slice(0, 32);
    return `ff:rl:${scope}:${digest}`;
  }

  async enforce(options: RateLimitCheckOptions, res?: Response): Promise<void> {
    const key = this.buildKey(options.scope, options.identifier);

    let result: unknown;
    try {
      const client = await this.valkey.ensureConnected();
      result = await client.eval(RATE_LIMIT_LUA, 1, key, String(options.windowSeconds));
    } catch {
      // Fail closed: authentication protection must never silently allow unlimited attempts
      // when its configured Valkey rate-limit dependency is unavailable.
      throw new ServiceUnavailableException(
        'Authentication rate-limit service is temporarily unavailable.',
      );
    }

    if (!Array.isArray(result) || result.length < 2) {
      throw new ServiceUnavailableException(
        'Authentication rate-limit service returned an invalid response.',
      );
    }

    const count = Number(result[0]);
    const pttlMs = Math.max(0, Number(result[1]));
    const retryAfterSeconds = Math.max(1, Math.ceil(pttlMs / 1000));

    if (count > options.limit) {
      res?.setHeader('Retry-After', String(retryAfterSeconds));
      throw new HttpException(
        `Too many authentication attempts. Please retry in ${retryAfterSeconds} seconds.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}
