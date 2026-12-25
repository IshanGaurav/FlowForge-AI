import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiConfigService } from '../config/api-config.service';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const FORM_CONTENT_TYPES = [
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/plain',
];
const SEC_FETCH_HEADERS = [
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
] as const;

function extractOrigin(urlValue: string | undefined): string | null {
  if (!urlValue) {
    return null;
  }
  try {
    const origin = new URL(urlValue).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Protects unsafe requests (including unauthenticated login/register) against
 * cross-origin form submissions and browser Origin/Referer stripping.
 * Never trusts Origin/Referer to grant identity.
 */
@Injectable()
export class OriginCheckGuard implements CanActivate {
  constructor(@Inject(ApiConfigService) private readonly config: ApiConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(request.method.toUpperCase())) {
      return true;
    }

    const allowedOrigins = new Set(this.config.corsAllowedOrigins);

    const secFetchSite = request.header('sec-fetch-site')?.toLowerCase();
    if (secFetchSite === 'cross-site') {
      throw new ForbiddenException('Cross-site requests are not permitted.');
    }

    const originHeader = request.header('origin');
    if (originHeader !== undefined) {
      const origin = extractOrigin(originHeader);
      if (!origin || !allowedOrigins.has(origin)) {
        throw new ForbiddenException('Untrusted request origin.');
      }
      return true;
    }

    const refererHeader = request.header('referer');
    if (refererHeader !== undefined) {
      const refererOrigin = extractOrigin(refererHeader);
      if (!refererOrigin || !allowedOrigins.has(refererOrigin)) {
        throw new ForbiddenException('Untrusted request referer.');
      }
      return true;
    }

    // Neither Origin nor Referer is present. Reject if any browser, form, Fetch-Metadata,
    // or Cookie header is present so browsers cannot bypass CSRF checks by stripping headers.
    const hasSecFetchHeader = SEC_FETCH_HEADERS.some((name) => request.header(name) !== undefined);
    if (hasSecFetchHeader) {
      throw new ForbiddenException('Origin or Referer header is required for browser requests.');
    }

    const userAgent = request.header('user-agent') ?? '';
    if (/Mozilla\//i.test(userAgent)) {
      throw new ForbiddenException('Origin or Referer header is required for browser requests.');
    }

    const contentType = (request.header('content-type') ?? '').toLowerCase();
    if (FORM_CONTENT_TYPES.some((formType) => contentType.startsWith(formType))) {
      throw new ForbiddenException('Origin or Referer header is required for form submissions.');
    }

    if (request.header('cookie') !== undefined) {
      throw new ForbiddenException(
        'Origin or Referer header is required for cookie-authenticated unsafe requests.',
      );
    }

    // Allow non-browser JSON API clients (curl/supertest) without cookies or browser markers.
    return true;
  }
}
