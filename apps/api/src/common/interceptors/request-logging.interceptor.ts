import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Response } from 'express';
import { Observable, tap } from 'rxjs';
import type { Logger } from '@flowforge/telemetry';
import { getSafeRequestPath } from '../http/request-path';
import type { RequestWithCorrelationId } from '../middleware/correlation-id.middleware';

@Injectable()
export class RequestLoggingInterceptor implements NestInterceptor {
  constructor(private readonly logger: Logger) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<RequestWithCorrelationId>();
    const response = http.getResponse<Response>();
    const startedAt = Date.now();

    return next.handle().pipe(
      tap({
        next: () => {
          this.logger.info(
            {
              event: 'http_request',
              requestId: request.requestId ?? 'unknown',
              method: request.method,
              path: getSafeRequestPath(request),
              statusCode: response.statusCode,
              durationMs: Date.now() - startedAt,
            },
            'HTTP request completed',
          );
        },
      }),
    );
  }
}
