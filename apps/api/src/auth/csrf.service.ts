import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ApiConfigService } from '../config/api-config.service';

@Injectable()
export class CsrfService {
  constructor(@Inject(ApiConfigService) private readonly config: ApiConfigService) {}

  /**
   * Derives a deterministic HMAC-SHA256 CSRF token bound to the specific server session
   * and session token hash. Never depends on client-supplied identity fields.
   */
  issueToken(sessionId: string, sessionTokenHash: string): string {
    return createHmac('sha256', this.config.csrfSecret)
      .update(`flowforge-csrf-v1:${sessionId}:${sessionTokenHash}`, 'utf8')
      .digest('base64url');
  }

  verifyToken(
    sessionId: string,
    sessionTokenHash: string,
    providedToken: string | undefined,
  ): boolean {
    if (!providedToken || providedToken.length < 16 || providedToken.length > 256) {
      return false;
    }

    const expected = this.issueToken(sessionId, sessionTokenHash);
    const expectedBuf = Buffer.from(expected, 'utf8');
    const providedBuf = Buffer.from(providedToken, 'utf8');

    if (expectedBuf.length !== providedBuf.length) {
      return false;
    }

    return timingSafeEqual(expectedBuf, providedBuf);
  }
}
