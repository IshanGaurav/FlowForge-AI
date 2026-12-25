import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import type { ApiErrorCode, ApiErrorEnvelope } from '@flowforge/contracts';
import { sanitizeErrorMessage, type Logger } from '@flowforge/telemetry';
import { getSafeRequestPath } from '../http/request-path';
import type { RequestWithCorrelationId } from '../middleware/correlation-id.middleware';

function statusToErrorCode(status: number): ApiErrorCode {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return 'BAD_REQUEST';
    case HttpStatus.UNAUTHORIZED:
      return 'UNAUTHORIZED';
    case HttpStatus.FORBIDDEN:
      return 'FORBIDDEN';
    case HttpStatus.NOT_FOUND:
      return 'NOT_FOUND';
    case HttpStatus.CONFLICT:
      return 'CONFLICT';
    case HttpStatus.UNPROCESSABLE_ENTITY:
      return 'UNPROCESSABLE_ENTITY';
    case HttpStatus.TOO_MANY_REQUESTS:
      return 'RATE_LIMITED';
    case HttpStatus.SERVICE_UNAVAILABLE:
      return 'SERVICE_UNAVAILABLE';
    default:
      return 'INTERNAL_ERROR';
  }
}

@Catch()
export class SanitizedHttpExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<RequestWithCorrelationId>();
    const requestId = request.requestId ?? 'unknown';

    const status =
      exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    let message = 'An internal server error occurred.';
    if (exception instanceof HttpException && status < 500) {
      const exceptionResponse = exception.getResponse();
      if (typeof exceptionResponse === 'string') {
        message = sanitizeErrorMessage(exceptionResponse, 'Request failed');
      } else if (
        typeof exceptionResponse === 'object' &&
        exceptionResponse !== null &&
        'message' in exceptionResponse
      ) {
        const rawMessage = (exceptionResponse as { message?: unknown }).message;
        if (typeof rawMessage === 'string') {
          message = sanitizeErrorMessage(rawMessage, 'Request failed');
        } else if (Array.isArray(rawMessage)) {
          message = sanitizeErrorMessage(rawMessage.join('; '), 'Validation failed');
        } else {
          message = sanitizeErrorMessage(exception.message, 'Request failed');
        }
      } else {
        message = sanitizeErrorMessage(exception.message, 'Request failed');
      }
    } else if (exception instanceof HttpException && status === HttpStatus.SERVICE_UNAVAILABLE) {
      message = 'Required service dependency is unavailable.';
    }

    if (status >= 500) {
      this.logger.error(
        {
          event: 'http_exception',
          requestId,
          statusCode: status,
          method: request.method,
          path: getSafeRequestPath(request),
          errorMessage: sanitizeErrorMessage(exception),
        },
        'Unhandled or server-side HTTP error',
      );
    }

    const envelope: ApiErrorEnvelope = {
      error: {
        code: statusToErrorCode(status),
        message,
        requestId,
      },
    };

    response.status(status).json(envelope);
  }
}
