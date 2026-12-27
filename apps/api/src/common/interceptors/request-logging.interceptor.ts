import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Response } from 'express';
import { Observable, catchError, finalize, tap, throwError } from 'rxjs';
import {
  SpanKind,
  SpanStatusCode,
  extractContextFromTraceparent,
  getActiveTraceContext,
  normalizeRouteGroup,
  parseValidTraceparent,
  statusCodeClass,
  withSpan,
  type FlowForgeMetrics,
  type Logger,
} from '@flowforge/telemetry';
import { getSafeRequestPath } from '../http/request-path';
import type { RequestWithCorrelationId } from '../middleware/correlation-id.middleware';

@Injectable()
export class RequestLoggingInterceptor implements NestInterceptor {
  constructor(
    private readonly logger: Logger,
    private readonly metrics?: FlowForgeMetrics,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<RequestWithCorrelationId>();
    const response = http.getResponse<Response>();
    const startedAt = process.hrtime.bigint();
    const safePath = getSafeRequestPath(request);
    const routeGroup = normalizeRouteGroup(safePath);
    const method = (request.method ?? 'GET').toUpperCase();

    // Validate externally supplied W3C traceparent strictly for tracing; never trust for auth.
    const incomingTraceparent = parseValidTraceparent(request.header('traceparent'));
    const parentContext = incomingTraceparent
      ? extractContextFromTraceparent(incomingTraceparent.raw)
      : undefined;

    this.metrics?.httpActiveRequests.inc();

    return new Observable((subscriber) => {
      void withSpan(
        `http.server ${method} ${routeGroup}`,
        {
          kind: SpanKind.SERVER,
          parentContext,
          attributes: {
            'http.request.method': method,
            'http.route': routeGroup,
            'flowforge.request_id': request.requestId ?? 'unknown',
          },
          tracerName: '@flowforge/api',
        },
        async (span) => {
          const active = getActiveTraceContext();
          if (active && !response.headersSent) {
            response.setHeader('X-Trace-Id', active.traceId);
          }

          await new Promise<void>((resolve) => {
            let finalStatus = response.statusCode || 200;
            next
              .handle()
              .pipe(
                tap({
                  next: () => {
                    finalStatus = response.statusCode || 200;
                    const durationSec = Number(process.hrtime.bigint() - startedAt) / 1e9;
                    const statusCls = statusCodeClass(finalStatus);
                    span.setAttribute('http.response.status_code', finalStatus);
                    if (finalStatus >= 500) {
                      span.setStatus({ code: SpanStatusCode.ERROR });
                    }
                    this.metrics?.httpRequestsTotal.labels(method, routeGroup, statusCls).inc();
                    this.metrics?.httpRequestDurationSeconds
                      .labels(method, routeGroup, statusCls)
                      .observe(durationSec);
                    if (finalStatus >= 400) {
                      this.metrics?.httpErrorsTotal.labels(method, routeGroup, statusCls).inc();
                    }
                    if (routeGroup !== '/metrics') {
                      this.logger.info(
                        {
                          event: 'http_request',
                          requestId: request.requestId ?? 'unknown',
                          method,
                          path: safePath,
                          statusCode: finalStatus,
                          durationMs: Math.round(durationSec * 1000),
                        },
                        'HTTP request completed',
                      );
                    }
                  },
                }),
                catchError((err: unknown) => {
                  finalStatus =
                    typeof (err as { getStatus?: () => number })?.getStatus === 'function'
                      ? (err as { getStatus: () => number }).getStatus()
                      : 500;
                  const durationSec = Number(process.hrtime.bigint() - startedAt) / 1e9;
                  const statusCls = statusCodeClass(finalStatus);
                  span.setAttribute('http.response.status_code', finalStatus);
                  if (finalStatus >= 500) {
                    span.setStatus({ code: SpanStatusCode.ERROR });
                  }
                  this.metrics?.httpRequestsTotal.labels(method, routeGroup, statusCls).inc();
                  this.metrics?.httpRequestDurationSeconds
                    .labels(method, routeGroup, statusCls)
                    .observe(durationSec);
                  this.metrics?.httpErrorsTotal.labels(method, routeGroup, statusCls).inc();
                  subscriber.error(err);
                  return throwError(() => err);
                }),
                finalize(() => {
                  this.metrics?.httpActiveRequests.dec();
                  resolve();
                }),
              )
              .subscribe({
                next: (val) => subscriber.next(val),
                error: () => {
                  // Already forwarded via catchError.
                },
                complete: () => subscriber.complete(),
              });
          });
        },
      );
    });
  }
}
