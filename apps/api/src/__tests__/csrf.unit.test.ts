import { describe, expect, it } from 'vitest';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { CsrfService } from '../auth/csrf.service';
import { OriginCheckGuard } from '../auth/origin-check.guard';
import type { ApiConfigService } from '../config/api-config.service';

function makeConfig(overrides: Partial<ApiConfigService> = {}): ApiConfigService {
  return {
    csrfSecret: 'unit_test_csrf_secret_at_least_32_chars_long',
    corsAllowedOrigins: ['http://localhost:3000'],
    ...overrides,
  } as ApiConfigService;
}

function makeHttpContext(method: string, headers: Record<string, string>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        method,
        header: (name: string) => headers[name.toLowerCase()],
      }),
    }),
  } as unknown as ExecutionContext;
}

describe('CsrfService & OriginCheckGuard', () => {
  it('binds CSRF tokens to both sessionId and sessionTokenHash', () => {
    const service = new CsrfService(makeConfig());
    const tokenA = service.issueToken('session-1', 'hash-aaa');
    const tokenB = service.issueToken('session-2', 'hash-bbb');

    expect(service.verifyToken('session-1', 'hash-aaa', tokenA)).toBe(true);
    expect(service.verifyToken('session-1', 'hash-aaa', tokenB)).toBe(false);
    expect(service.verifyToken('session-1', 'hash-aaa', undefined)).toBe(false);
    expect(service.verifyToken('session-1', 'hash-aaa', 'invalid-token')).toBe(false);
    expect(service.verifyToken('session-1', 'hash-ccc', tokenA)).toBe(false);
  });

  it('allows trusted origins and rejects cross-origin/untrusted unsafe requests', () => {
    const guard = new OriginCheckGuard(makeConfig());

    expect(guard.canActivate(makeHttpContext('POST', { origin: 'http://localhost:3000' }))).toBe(
      true,
    );
    expect(guard.canActivate(makeHttpContext('GET', { origin: 'http://evil.example' }))).toBe(true);

    expect(() =>
      guard.canActivate(makeHttpContext('POST', { origin: 'http://evil.example' })),
    ).toThrow(ForbiddenException);

    expect(() =>
      guard.canActivate(makeHttpContext('POST', { 'sec-fetch-site': 'cross-site' })),
    ).toThrow(ForbiddenException);

    expect(() =>
      guard.canActivate(makeHttpContext('POST', { referer: 'http://evil.example/form' })),
    ).toThrow(ForbiddenException);

    // Origin: null (sandboxed iframe / stripped redirect)
    expect(() => guard.canActivate(makeHttpContext('POST', { origin: 'null' }))).toThrow(
      ForbiddenException,
    );

    // Missing Origin/Referer with browser/form/cookie markers must be rejected
    expect(() => guard.canActivate(makeHttpContext('POST', { 'sec-fetch-mode': 'cors' }))).toThrow(
      ForbiddenException,
    );

    expect(() =>
      guard.canActivate(
        makeHttpContext('POST', { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
      ),
    ).toThrow(ForbiddenException);

    expect(() =>
      guard.canActivate(
        makeHttpContext('POST', { 'content-type': 'application/x-www-form-urlencoded' }),
      ),
    ).toThrow(ForbiddenException);

    expect(() => guard.canActivate(makeHttpContext('POST', { cookie: 'ff_session=abc' }))).toThrow(
      ForbiddenException,
    );
  });
});
