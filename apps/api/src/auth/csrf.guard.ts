import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthenticatedRequest } from './auth.types';
import { CsrfService } from './csrf.service';
import { OriginCheckGuard } from './origin-check.guard';

export const CSRF_HEADER_NAME = 'x-csrf-token';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(
    @Inject(OriginCheckGuard) private readonly originCheckGuard: OriginCheckGuard,
    @Inject(CsrfService) private readonly csrfService: CsrfService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (SAFE_METHODS.has(request.method.toUpperCase())) {
      return true;
    }

    this.originCheckGuard.canActivate(context);

    if (!request.auth) {
      throw new UnauthorizedException('Authentication required.');
    }

    const providedToken = request.header(CSRF_HEADER_NAME);
    const valid = this.csrfService.verifyToken(
      request.auth.sessionId,
      request.auth.sessionTokenHash,
      providedToken,
    );

    if (!valid) {
      throw new ForbiddenException('Invalid or missing CSRF token.');
    }

    return true;
  }
}
