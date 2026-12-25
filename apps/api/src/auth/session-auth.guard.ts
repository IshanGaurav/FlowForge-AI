import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthenticatedRequest } from './auth.types';
import { SessionService } from './session.service';

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(@Inject(SessionService) private readonly sessionService: SessionService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const rawToken = (request.cookies as Record<string, string | undefined> | undefined)?.[
      this.sessionService.cookieName
    ];

    const auth = await this.sessionService.validateSessionToken(rawToken);
    if (!auth) {
      throw new UnauthorizedException('Authentication required.');
    }

    request.auth = auth;
    return true;
  }
}
