import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EnvValidationError, parseEnv } from '../env';

describe('parseEnv sanitization', () => {
  const schema = z.object({
    DATABASE_URL: z.string().url(),
    SECRET_TOKEN: z.string().min(32),
    PORT: z.coerce.number().int().min(1).max(65535),
  });

  it('throws EnvValidationError without leaking raw secret values', () => {
    const leakedPassword = 'super_secret_password_123';
    const leakedToken = 'tok_short_secret_value';

    try {
      parseEnv(
        schema,
        {
          DATABASE_URL: `not-a-url-with-${leakedPassword}`,
          SECRET_TOKEN: leakedToken,
          PORT: '99999',
        },
        '@flowforge/test-service',
      );
      expect.fail('Expected parseEnv to throw EnvValidationError');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      const message = (error as Error).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('SECRET_TOKEN');
      expect(message).toContain('PORT');
      expect(message).not.toContain(leakedPassword);
      expect(message).not.toContain(leakedToken);
    }
  });

  it('returns parsed values when valid', () => {
    const parsed = parseEnv(
      schema,
      {
        DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/db',
        SECRET_TOKEN: 'a'.repeat(32),
        PORT: '4000',
      },
      '@flowforge/test-service',
    );
    expect(parsed.PORT).toBe(4000);
  });
});
