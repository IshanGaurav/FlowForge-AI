import { describe, expect, it } from 'vitest';
import { EnvValidationError } from '@flowforge/contracts';
import { loadApiEnv } from '../config/env';

describe('loadApiEnv', () => {
  const validEnv = {
    NODE_ENV: 'test',
    API_HOST: '127.0.0.1',
    API_PORT: '4000',
    DATABASE_URL: 'postgresql://flowforge:dev_only@127.0.0.1:5432/flowforge_dev',
    VALKEY_URL: 'redis://127.0.0.1:6379',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000, http://127.0.0.1:3000',
    HEALTH_CHECK_TIMEOUT_MS: '2000',
    CSRF_SECRET: 'test-csrf-placeholder-'.padEnd(36, '0'),
    SESSION_COOKIE_SECURE: 'false',
  };

  it('parses valid API environment configuration', () => {
    const config = loadApiEnv(validEnv);
    expect(config.port).toBe(4000);
    expect(config.corsAllowedOrigins).toEqual(['http://localhost:3000', 'http://127.0.0.1:3000']);
  });

  it('rejects invalid URLs, ports, and empty CORS without leaking credentials', () => {
    const secret = ['db', 'test', 'placeholder', '0000'].join('-');
    try {
      loadApiEnv({
        ...validEnv,
        DATABASE_URL: `mysql://admin:${secret}@db.local/app`,
        API_PORT: '70000',
        CORS_ALLOWED_ORIGINS: '',
      });
      expect.fail('Expected loadApiEnv to throw EnvValidationError');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      const message = (error as Error).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('API_PORT');
      expect(message).toContain('CORS_ALLOWED_ORIGINS');
      expect(message).not.toContain(secret);
    }
  });
});
