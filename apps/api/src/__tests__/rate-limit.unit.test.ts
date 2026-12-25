import { describe, expect, it, vi } from 'vitest';
import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import { RateLimitService } from '../auth/rate-limit.service';
import type { ApiConfigService } from '../config/api-config.service';
import type { ValkeyService } from '../infrastructure/queue/valkey.service';

describe('RateLimitService', () => {
  const config = {
    csrfSecret: 'unit_test_csrf_secret_at_least_32_chars_long',
  } as ApiConfigService;

  it('hashes email/IP identifiers so raw values never appear in Valkey keys', () => {
    const service = new RateLimitService(config, {} as ValkeyService);
    const key = service.buildKey('login_account', 'sensitive.user@example.com');
    expect(key).toMatch(/^ff:rl:login_account:[a-f0-9]{32}$/);
    expect(key).not.toContain('sensitive.user');
  });

  it('throws 429 with Retry-After when limit is exceeded', async () => {
    const setHeader = vi.fn();
    const valkey = {
      ensureConnected: vi.fn().mockResolvedValue({
        eval: vi.fn().mockResolvedValue([11, 45_200]),
      }),
    } as unknown as ValkeyService;

    const service = new RateLimitService(config, valkey);

    try {
      await service.enforce(
        { scope: 'login_account', identifier: 'user@example.com', limit: 10, windowSeconds: 60 },
        { setHeader } as unknown as Response,
      );
      expect.fail('Expected 429 HttpException');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(setHeader).toHaveBeenCalledWith('Retry-After', '46');
    }
  });

  it('fails closed with 503 when Valkey is unavailable', async () => {
    const valkey = {
      ensureConnected: vi.fn().mockRejectedValue(new Error('Valkey down')),
    } as unknown as ValkeyService;

    const service = new RateLimitService(config, valkey);

    await expect(
      service.enforce({
        scope: 'login_ip',
        identifier: '127.0.0.1',
        limit: 20,
        windowSeconds: 60,
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
