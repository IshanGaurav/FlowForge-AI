import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETRY_POLICY,
  computeRetryDelayMs,
  evaluateRetryDecision,
  isRetryableErrorClass,
} from '../retry-policy';

describe('retry policy and error classification', () => {
  it('classifies retryable vs non-retryable error classes', () => {
    expect(isRetryableErrorClass('TRANSIENT')).toBe(true);
    expect(isRetryableErrorClass('DEPENDENCY_UNAVAILABLE')).toBe(true);
    expect(isRetryableErrorClass('TIMEOUT')).toBe(true);
    expect(isRetryableErrorClass('LEASE_LOST')).toBe(true);

    expect(isRetryableErrorClass('PERMANENT')).toBe(false);
    expect(isRetryableErrorClass('CANCELLED')).toBe(false);
    expect(isRetryableErrorClass('UNKNOWN_UNSAFE')).toBe(false);
  });

  it('computes bounded exponential backoff with deterministic jitter', () => {
    const policy = {
      ...DEFAULT_RETRY_POLICY,
      baseDelayMs: 1000,
      maxDelayMs: 5000,
      backoffMultiplier: 2,
      jitterRatio: 0.2,
    };

    // randomFn = 0.5 yields neutral jitter (factor = 0)
    expect(computeRetryDelayMs(1, policy, () => 0.5)).toBe(1000);
    expect(computeRetryDelayMs(2, policy, () => 0.5)).toBe(2000);
    expect(computeRetryDelayMs(3, policy, () => 0.5)).toBe(4000);
    expect(computeRetryDelayMs(4, policy, () => 0.5)).toBe(5000);

    // min / max jitter bounds
    expect(computeRetryDelayMs(1, policy, () => 0)).toBe(800);
    expect(computeRetryDelayMs(1, policy, () => 1)).toBe(1200);
  });

  it('stops retrying on permanent errors or exhausted attempt budget', () => {
    const perm = evaluateRetryDecision({
      errorClass: 'PERMANENT',
      attemptCount: 1,
      maxAttempts: 3,
      nowMs: 1000,
    });
    expect(perm).toEqual({ shouldRetry: false, reason: 'NON_RETRYABLE_ERROR' });

    const exhausted = evaluateRetryDecision({
      errorClass: 'TRANSIENT',
      attemptCount: 3,
      maxAttempts: 3,
      nowMs: 1000,
    });
    expect(exhausted).toEqual({ shouldRetry: false, reason: 'ATTEMPT_BUDGET_EXHAUSTED' });

    const retry = evaluateRetryDecision({
      errorClass: 'LEASE_LOST',
      attemptCount: 1,
      maxAttempts: 3,
      nowMs: 10_000,
      policy: { ...DEFAULT_RETRY_POLICY, baseDelayMs: 500, jitterRatio: 0 },
    });
    expect(retry).toEqual({
      shouldRetry: true,
      delayMs: 500,
      nextAttemptAt: new Date(10_500),
    });
  });
});
