import { randomUUID } from 'node:crypto';
import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { RequestIdSchema } from '@flowforge/contracts';

export const REQUEST_ID_HEADER = 'x-request-id';

export interface RequestWithCorrelationId extends Request {
  requestId?: string;
}

@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  use(req: RequestWithCorrelationId, res: Response, next: NextFunction): void {
    const incoming = req.header(REQUEST_ID_HEADER);
    const parsed = incoming ? RequestIdSchema.safeParse(incoming) : null;
    const requestId = parsed?.success ? parsed.data : randomUUID();

    req.requestId = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);
    next();
  }
}
