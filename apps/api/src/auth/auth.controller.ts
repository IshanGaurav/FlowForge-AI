import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  LoginRequestSchema,
  RegisterRequestSchema,
  type AuthMeResponse,
} from '@flowforge/contracts';
import { parseZodInput } from '../common/http/zod-validation';
import { AuthService } from './auth.service';
import type { AuthenticatedRequest } from './auth.types';
import { CsrfGuard } from './csrf.guard';
import { OriginCheckGuard } from './origin-check.guard';
import { SessionAuthGuard } from './session-auth.guard';
import { SessionService } from './session.service';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(SessionService) private readonly sessionService: SessionService,
  ) {}

  private extractClientIp(req: AuthenticatedRequest): string {
    // Do NOT trust arbitrary X-Forwarded-For headers.
    return req.socket.remoteAddress ?? req.ip ?? 'unknown';
  }

  private extractCookieToken(req: AuthenticatedRequest): string | undefined {
    return (req.cookies as Record<string, string | undefined> | undefined)?.[
      this.sessionService.cookieName
    ];
  }

  @Post('register')
  @UseGuards(OriginCheckGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register a new account and create its initial owned workspace' })
  async register(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthMeResponse> {
    const input = parseZodInput(RegisterRequestSchema, body, 'Invalid registration payload');
    return this.authService.register(
      input,
      this.extractClientIp(req),
      this.extractCookieToken(req),
      res,
    );
  }

  @Post('login')
  @UseGuards(OriginCheckGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate with email and password and issue a new session' })
  async login(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthMeResponse> {
    const input = parseZodInput(LoginRequestSchema, body, 'Invalid login payload');
    return this.authService.login(
      input,
      this.extractClientIp(req),
      this.extractCookieToken(req),
      res,
    );
  }

  @Post('logout')
  @UseGuards(SessionAuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiCookieAuth()
  @ApiOperation({ summary: 'Revoke the active session and clear the session cookie' })
  async logout(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    if (!req.auth) {
      throw new UnauthorizedException('Authentication required.');
    }
    return this.authService.logout(req.auth, res);
  }

  @Get('me')
  @UseGuards(SessionAuthGuard)
  @ApiCookieAuth()
  @ApiOperation({ summary: 'Return the authenticated user, workspaces, and CSRF token' })
  async me(@Req() req: AuthenticatedRequest): Promise<AuthMeResponse> {
    if (!req.auth) {
      throw new UnauthorizedException('Authentication required.');
    }
    return this.authService.buildMeResponse(req.auth);
  }
}
