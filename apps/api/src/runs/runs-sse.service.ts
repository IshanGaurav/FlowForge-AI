import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  SSE_EVENT_ACCESS_REVOKED,
  SSE_EVENT_EXECUTION,
  SSE_EVENT_RUN_TERMINAL,
  SSE_EVENT_STREAM_END,
  hasWorkspacePermission,
  type ExecutionEventItem,
  type MembershipRole,
} from '@flowforge/contracts';
import { ApiConfigService } from '../config/api-config.service';
import { DatabaseService } from '../infrastructure/database/database.service';

const TERMINAL_RUN_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW']);

export interface StreamRunEventsParams {
  readonly workspaceId: string;
  readonly runId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly afterSeqQuery?: string;
  readonly lastEventIdHeader?: string;
  readonly req: Request;
  readonly res: Response;
}

function parseNonNegativeSeq(raw: string | undefined, label: string): number | null {
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new UnprocessableEntityException(`Invalid ${label}: must be a non-negative integer.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new UnprocessableEntityException(`Invalid ${label}: out of range.`);
  }
  return parsed;
}

/**
 * Resolves initial SSE resume cursor.
 * Precedence: `Last-Event-ID` HTTP header overrides `?afterSeq=` query parameter; defaults to 0.
 */
export function resolveSseStartCursor(lastEventIdHeader?: string, afterSeqQuery?: string): number {
  const fromHeader = parseNonNegativeSeq(lastEventIdHeader, 'Last-Event-ID');
  if (fromHeader !== null) {
    return fromHeader;
  }
  const fromQuery = parseNonNegativeSeq(afterSeqQuery, 'afterSeq');
  return fromQuery ?? 0;
}

function formatSseFrame(eventName: string, data: unknown, id?: number): string {
  const lines: string[] = [];
  if (id !== undefined) {
    lines.push(`id: ${id}`);
  }
  lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

function delayOrClose(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForDrainOrAbort(res: Response, signal: AbortSignal): Promise<void> {
  if (signal.aborted || res.destroyed || res.writableEnded) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const cleanup = () => {
      res.removeListener('drain', onDone);
      signal.removeEventListener('abort', onDone);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    res.once('drain', onDone);
    signal.addEventListener('abort', onDone, { once: true });
  });
}

/**
 * Bounded PostgreSQL-backed Server-Sent Events (SSE) streamer for execution events.
 *
 * Guarantees:
 * - PostgreSQL `execution_events` is the sole durable source of truth (no in-memory history).
 * - Never holds open PostgreSQL transactions while streaming.
 * - Periodically re-verifies session validity (expiry/revocation) and workspace membership.
 * - Enforces per-user and global concurrent stream limits (HTTP 429).
 * - Supports `Last-Event-ID` header resume (precedence over `?afterSeq=`).
 * - Heartbeat comments never carry an `id:` field and never advance the durable sequence cursor.
 * - Cleanly releases resources on client disconnect, revocation, terminal status, or max lifetime.
 */
@Injectable()
export class RunsSseService {
  private activeGlobal = 0;
  private readonly activeByUser = new Map<string, number>();

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
  ) {}

  getActiveStreamCounts(): { global: number; byUser: ReadonlyMap<string, number> } {
    return { global: this.activeGlobal, byUser: this.activeByUser };
  }

  private acquireSlot(userId: string): void {
    const userCount = this.activeByUser.get(userId) ?? 0;
    if (this.activeGlobal >= this.config.sseMaxConcurrentGlobal) {
      throw new HttpException(
        'Too many active execution streams. Retry shortly.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (userCount >= this.config.sseMaxConcurrentPerUser) {
      throw new HttpException(
        'Too many concurrent execution streams for this account.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.activeGlobal += 1;
    this.activeByUser.set(userId, userCount + 1);
  }

  private releaseSlot(userId: string): void {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    const next = (this.activeByUser.get(userId) ?? 1) - 1;
    if (next <= 0) {
      this.activeByUser.delete(userId);
    } else {
      this.activeByUser.set(userId, next);
    }
  }

  private async isAccessStillValid(
    sessionId: string,
    workspaceId: string,
    userId: string,
  ): Promise<boolean> {
    const db = this.database.getClient();
    const now = new Date();
    const [session, membership] = await Promise.all([
      db.session.findUnique({
        where: { id: sessionId },
        select: { revokedAt: true, expiresAt: true, userId: true },
      }),
      db.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId } },
        select: { role: true },
      }),
    ]);

    if (
      !session ||
      session.userId !== userId ||
      session.revokedAt !== null ||
      session.expiresAt <= now
    ) {
      return false;
    }
    if (
      !membership ||
      !hasWorkspacePermission(membership.role as MembershipRole, 'workflows:read')
    ) {
      return false;
    }
    return true;
  }

  async streamRunEvents(params: StreamRunEventsParams): Promise<void> {
    const startCursor = resolveSseStartCursor(params.lastEventIdHeader, params.afterSeqQuery);

    const runExists = await this.database.getClient().workflowRun.findFirst({
      where: { id: params.runId, workspaceId: params.workspaceId },
      select: { id: true, status: true },
    });
    if (!runExists) {
      throw new NotFoundException('Workflow run not found.');
    }

    this.acquireSlot(params.userId);

    const { res } = params;
    const abortController = new AbortController();
    const onClose = () => {
      abortController.abort();
    };
    // Listen on `res.on('close')` (reliable for bodyless GET requests in Node 24)
    // and `req.on('aborted')` for abrupt client disconnects.
    res.on('close', onClose);
    params.req.on('aborted', onClose);

    let cursor = startCursor;
    const openedAt = Date.now();
    let lastHeartbeatAt = openedAt;
    let lastReauthAt = openedAt;

    try {
      res.status(HttpStatus.OK);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const writeFrame = async (frame: string): Promise<boolean> => {
        if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
          return false;
        }
        const ok = res.write(frame);
        if (!ok) {
          await waitForDrainOrAbort(res, abortController.signal);
        }
        return !abortController.signal.aborted && !res.destroyed && !res.writableEnded;
      };

      const db = this.database.getClient();
      const batchSize = this.config.sseBatchSize;
      const pollMs = this.config.ssePollIntervalMs;
      const heartbeatMs = this.config.sseHeartbeatIntervalMs;
      const reauthMs = this.config.sseReauthIntervalMs;
      const maxLifetimeMs = this.config.sseMaxLifetimeMs;

      while (!abortController.signal.aborted && !res.destroyed && !res.writableEnded) {
        const nowMs = Date.now();

        if (nowMs - openedAt >= maxLifetimeMs) {
          await writeFrame(
            formatSseFrame(SSE_EVENT_STREAM_END, { reason: 'max_lifetime', lastSeq: cursor }),
          );
          break;
        }

        if (nowMs - lastReauthAt >= reauthMs) {
          lastReauthAt = nowMs;
          const valid = await this.isAccessStillValid(
            params.sessionId,
            params.workspaceId,
            params.userId,
          );
          if (!valid) {
            await writeFrame(formatSseFrame(SSE_EVENT_ACCESS_REVOKED, { reason: 'unauthorized' }));
            break;
          }
        }

        const rows = await db.executionEvent.findMany({
          where: {
            workspaceId: params.workspaceId,
            runId: params.runId,
            seq: { gt: cursor },
          },
          orderBy: { seq: 'asc' },
          take: batchSize,
        });

        if (rows.length > 0) {
          let keepGoing = true;
          for (const evt of rows) {
            const item: ExecutionEventItem = {
              id: evt.id,
              seq: evt.seq,
              type: evt.type,
              payload:
                evt.payload !== null &&
                typeof evt.payload === 'object' &&
                !Array.isArray(evt.payload)
                  ? (evt.payload as Record<string, unknown>)
                  : {},
              createdAt: evt.createdAt.toISOString(),
            };
            const wrote = await writeFrame(formatSseFrame(SSE_EVENT_EXECUTION, item, item.seq));
            if (!wrote) {
              keepGoing = false;
              break;
            }
            cursor = evt.seq;
          }

          if (!keepGoing) {
            break;
          }

          // If a full batch was returned, immediately drain the next catch-up batch.
          if (rows.length === batchSize) {
            continue;
          }
        }

        const runState = await db.workflowRun.findFirst({
          where: { id: params.runId, workspaceId: params.workspaceId },
          select: { status: true },
        });
        if (!runState) {
          await writeFrame(
            formatSseFrame(SSE_EVENT_STREAM_END, { reason: 'run_deleted', lastSeq: cursor }),
          );
          break;
        }
        if (TERMINAL_RUN_STATUSES.has(runState.status)) {
          // Final check for any events committed right as the run turned terminal.
          const tail = await db.executionEvent.findMany({
            where: {
              workspaceId: params.workspaceId,
              runId: params.runId,
              seq: { gt: cursor },
            },
            orderBy: { seq: 'asc' },
            take: batchSize,
          });
          for (const evt of tail) {
            const item: ExecutionEventItem = {
              id: evt.id,
              seq: evt.seq,
              type: evt.type,
              payload:
                evt.payload !== null &&
                typeof evt.payload === 'object' &&
                !Array.isArray(evt.payload)
                  ? (evt.payload as Record<string, unknown>)
                  : {},
              createdAt: evt.createdAt.toISOString(),
            };
            await writeFrame(formatSseFrame(SSE_EVENT_EXECUTION, item, item.seq));
            cursor = evt.seq;
          }
          if (tail.length < batchSize) {
            await writeFrame(
              formatSseFrame(SSE_EVENT_RUN_TERMINAL, {
                status: runState.status,
                lastSeq: cursor,
              }),
            );
            break;
          }
          continue;
        }

        if (Date.now() - lastHeartbeatAt >= heartbeatMs) {
          lastHeartbeatAt = Date.now();
          // SSE comment heartbeat intentionally has no `id:` so it never advances Last-Event-ID.
          const wrote = await writeFrame(': heartbeat\n\n');
          if (!wrote) {
            break;
          }
        }

        await delayOrClose(pollMs, abortController.signal);
      }
    } finally {
      res.removeListener('close', onClose);
      params.req.removeListener('aborted', onClose);
      this.releaseSlot(params.userId);
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
  }
}
