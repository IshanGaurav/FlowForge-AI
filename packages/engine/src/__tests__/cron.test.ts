import { describe, expect, it } from 'vitest';
import {
  CRON_MAX_LENGTH,
  CronValidationError,
  buildScheduleOccurrenceKey,
  collectDueUtcOccurrences,
  computeNextUtcOccurrence,
  validateCronExpression,
} from '../cron';

describe('bounded UTC cron utilities (unit)', () => {
  it('accepts valid 5-field ASCII UTC expressions and computes next occurrence in UTC', () => {
    expect(validateCronExpression('0 9 * * *')).toBe('0 9 * * *');
    expect(validateCronExpression('*/15 * * * *')).toBe('*/15 * * * *');

    const next = computeNextUtcOccurrence('0 9 * * *', new Date('2026-12-27T08:30:00.000Z'));
    expect(next.toISOString()).toBe('2026-12-27T09:00:00.000Z');
  });

  it('rejects oversized, non-ASCII, 6-field sub-minute, and invalid expressions', () => {
    expect(() => validateCronExpression('')).toThrow(CronValidationError);
    expect(() => validateCronExpression('0 '.repeat(CRON_MAX_LENGTH))).toThrow(CronValidationError);
    expect(() => validateCronExpression('*/10 * * * * *')).toThrow(CronValidationError);
    expect(() => validateCronExpression('0 9 * * MON')).toThrow(CronValidationError);
    expect(() => validateCronExpression('99 9 * * *')).toThrow(CronValidationError);
    expect(() => validateCronExpression('0 9 * * *; rm -rf /')).toThrow(CronValidationError);
  });

  it('applies bounded missed-occurrence catch-up and records skipped count', () => {
    const firstDueAt = new Date('2026-12-27T00:00:00.000Z');
    const now = new Date('2026-12-27T05:30:00.000Z');

    const batch = collectDueUtcOccurrences({
      expression: '0 * * * *',
      firstDueAt,
      now,
      maxCatchUp: 1, // max 2 runs (current + 1 catch-up)
    });

    expect(batch.toRun.map((d) => d.toISOString())).toEqual([
      '2026-12-27T04:00:00.000Z',
      '2026-12-27T05:00:00.000Z',
    ]);
    expect(batch.skippedCount).toBe(4);
    expect(batch.nextDueAt.toISOString()).toBe('2026-12-27T06:00:00.000Z');
  });

  it('builds deterministic UTC-based occurrence keys', () => {
    const ts = new Date('2026-12-27T09:00:00.000Z');
    expect(buildScheduleOccurrenceKey('trig-1', ts)).toBe('sched:trig-1:2026-12-27T09:00:00.000Z');
  });
});
