import { CronExpressionParser } from 'cron-parser';

export const CRON_MAX_LENGTH = 100;
const CRON_ASCII_PATTERN = /^[0-9*/,\- ]+$/;

export class CronValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronValidationError';
  }
}

/**
 * Validates a standard 5-field UTC cron expression with strict security bounds:
 * - Maximum length: 100 characters
 * - Restricted ASCII charset: digits, `*`, `/`, `,`, `-`, space
 * - Strictly 5 whitespace-separated fields (no seconds field / no sub-minute schedules)
 * - Fixed UTC timezone
 * - Verified by `cron-parser@5.10.7`
 */
export function validateCronExpression(rawExpression: string): string {
  if (typeof rawExpression !== 'string') {
    throw new CronValidationError('Cron expression must be a string.');
  }

  const trimmed = rawExpression.trim();
  if (trimmed.length === 0) {
    throw new CronValidationError('Cron expression cannot be empty.');
  }
  if (trimmed.length > CRON_MAX_LENGTH) {
    throw new CronValidationError(
      `Cron expression length (${trimmed.length}) exceeds limit of ${CRON_MAX_LENGTH} characters.`,
    );
  }
  if (!CRON_ASCII_PATTERN.test(trimmed)) {
    throw new CronValidationError(
      'Cron expression must contain only standard 5-field ASCII characters (0-9 * / , - space).',
    );
  }

  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new CronValidationError(
      `Cron expression must have exactly 5 fields (minute hour dom month dow); received ${fields.length}.`,
    );
  }

  try {
    const parsed = CronExpressionParser.parse(trimmed, {
      tz: 'UTC',
      currentDate: new Date('2026-01-01T00:00:00.000Z'),
    });
    // Probe one occurrence to ensure the expression is satisfiable.
    const next = parsed.next().toDate();
    if (!Number.isFinite(next.getTime())) {
      throw new CronValidationError('Cron expression produced an invalid occurrence timestamp.');
    }
  } catch (error) {
    if (error instanceof CronValidationError) {
      throw error;
    }
    throw new CronValidationError(
      error instanceof Error
        ? `Invalid cron expression: ${error.message}`
        : 'Invalid cron expression.',
    );
  }

  return trimmed;
}

/**
 * Computes the next UTC occurrence strictly after `afterDate`.
 */
export function computeNextUtcOccurrence(expression: string, afterDate: Date): Date {
  const normalized = validateCronExpression(expression);
  const parsed = CronExpressionParser.parse(normalized, {
    tz: 'UTC',
    currentDate: afterDate,
  });
  return parsed.next().toDate();
}

export interface DueOccurrenceBatch {
  /** Occurrences to execute (bounded by `maxCatchUp + 1`, oldest first within catch-up window). */
  readonly toRun: readonly Date[];
  /** Number of missed occurrences skipped beyond the bounded catch-up ceiling. */
  readonly skippedCount: number;
  /** Authoritative next UTC occurrence strictly after `now`. */
  readonly nextDueAt: Date;
}

/**
 * Computes due scheduled occurrences between `scheduledDueAt` and `now` under a bounded
 * missed-occurrence policy so prolonged scheduler downtime never unleashes an unbounded backlog.
 *
 * Bounded expansion caps iteration at `MAX_CRON_SCAN_STEPS = 500`.
 */
const MAX_CRON_SCAN_STEPS = 500;

export function collectDueUtcOccurrences(params: {
  readonly expression: string;
  readonly firstDueAt: Date;
  readonly now: Date;
  readonly maxCatchUp: number;
}): DueOccurrenceBatch {
  const normalized = validateCronExpression(params.expression);
  const maxRuns = Math.max(1, Math.min(10, Math.floor(params.maxCatchUp) + 1));

  if (params.firstDueAt.getTime() > params.now.getTime()) {
    return {
      toRun: [],
      skippedCount: 0,
      nextDueAt: params.firstDueAt,
    };
  }

  const allDue: Date[] = [new Date(params.firstDueAt.getTime())];
  const parsed = CronExpressionParser.parse(normalized, {
    tz: 'UTC',
    currentDate: params.firstDueAt,
  });

  let nextDueAt: Date;
  let scanned = 0;

  while (true) {
    const candidate = parsed.next().toDate();
    if (candidate.getTime() > params.now.getTime()) {
      nextDueAt = candidate;
      break;
    }
    scanned += 1;
    allDue.push(candidate);
    if (scanned >= MAX_CRON_SCAN_STEPS) {
      // Jump directly past `now` to avoid unbounded loops on very tight cron schedules.
      nextDueAt = computeNextUtcOccurrence(normalized, params.now);
      break;
    }
  }

  if (allDue.length <= maxRuns) {
    return {
      toRun: allDue,
      skippedCount: 0,
      nextDueAt,
    };
  }

  // Keep the most recent `maxRuns` occurrences and record the rest as skipped.
  const skippedCount = allDue.length - maxRuns;
  const toRun = allDue.slice(skippedCount);
  return {
    toRun,
    skippedCount,
    nextDueAt,
  };
}

/**
 * Deterministic occurrence key scoped to a trigger and exact UTC minute slot.
 */
export function buildScheduleOccurrenceKey(triggerId: string, occurrenceAt: Date): string {
  return `sched:${triggerId}:${occurrenceAt.toISOString()}`;
}
