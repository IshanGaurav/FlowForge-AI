import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CsrfGuard } from './csrf.guard';
import { CsrfService } from './csrf.service';
import { OriginCheckGuard } from './origin-check.guard';
import { PasswordService } from './password.service';
import { RateLimitService } from './rate-limit.service';
import { SessionAuthGuard } from './session-auth.guard';
import { SessionService } from './session.service';

@Global()
@Module({
  controllers: [AuthController],
  providers: [
    PasswordService,
    SessionService,
    CsrfService,
    RateLimitService,
    OriginCheckGuard,
    SessionAuthGuard,
    CsrfGuard,
    AuthService,
  ],
  exports: [
    PasswordService,
    SessionService,
    CsrfService,
    RateLimitService,
    OriginCheckGuard,
    SessionAuthGuard,
    CsrfGuard,
  ],
})
export class AuthModule {}
