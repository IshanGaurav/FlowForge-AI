import type { ExecutionErrorClass } from '@flowforge/contracts';

export class ExecutionError extends Error {
  readonly errorClass: ExecutionErrorClass;
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(
    errorClass: ExecutionErrorClass,
    code: string,
    message: string,
    options?: { retryAfterMs?: number },
  ) {
    super(message);
    this.name = 'ExecutionError';
    this.errorClass = errorClass;
    this.code = code;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

export interface RetryPolicyConfig {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly backoffMultiplier: number;
  readonly jitterRatio: number;
  readonly defaultTimeoutMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicyConfig = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  backoffMultiplier: 2,
  jitterRatio: 0.25,
  defaultTimeoutMs: 15_000,
};

const RETRYABLE_ERROR_CLASSES: ReadonlySet<ExecutionErrorClass> = new Set([
  'TRANSIENT',
  'DEPENDENCY_UNAVAILABLE',
  'TIMEOUT',
  'LEASE_LOST',
]);

export function isRetryableErrorClass(errorClass: ExecutionErrorClass): boolean {
  return RETRYABLE_ERROR_CLASSES.has(errorClass);
}

/**
 * Classifies an arbitrary thrown value into a normalized `ExecutionError`.
 * Unknown non-ExecutionError failures are treated as `PERMANENT` unless flagged otherwise
 * so deterministic bugs do not burn retry budgets indefinitely.
 */
export function classifyExecutionError(error: unknown): ExecutionError {
  if (error instanceof ExecutionError) {
    return error;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return new ExecutionError('CANCELLED', 'EXECUTION_ABORTED', 'Node execution was aborted.');
    }
    return new ExecutionError('PERMANENT', 'NODE_EXECUTION_ERROR', error.message || 'Node failed');
  }
  return new ExecutionError('PERMANENT', 'NODE_EXECUTION_ERROR', 'Node execution failed');
}

export function computeRetryDelayMs(
  attemptCount: number,
  policy: RetryPolicyConfig = DEFAULT_RETRY_POLICY,
  randomFn: () => number = Math.random,
): number {
  const exponent = Math.max(0, attemptCount - 1);
  const exponential = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * Math.pow(policy.backoffMultiplier, exponent),
  );
  if (policy.jitterRatio <= 0) {
    return Math.round(exponential);
  }
  const boundedRandom = Math.min(1, Math.max(0, randomFn()));
  const jitterSpread = exponential * policy.jitterRatio;
  const jittered = exponential + (boundedRandom * 2 - 1) * jitterSpread;
  return Math.max(0, Math.min(policy.maxDelayMs, Math.round(jittered)));
}

export interface EvaluateRetryDecisionInput {
  readonly errorClass: ExecutionErrorClass;
  readonly attemptCount: number;
  readonly maxAttempts?: number;
  readonly nowMs: number;
  readonly retryAfterMs?: number;
  readonly policy?: RetryPolicyConfig;
  readonly randomFn?: () => number;
}

export type RetryDecision =
  | {
      readonly shouldRetry: true;
      readonly delayMs: number;
      readonly nextAttemptAt: Date;
    }
  | {
      readonly shouldRetry: false;
      readonly reason: 'NON_RETRYABLE_ERROR' | 'ATTEMPT_BUDGET_EXHAUSTED';
    };

/**
 * PostgreSQL owns logical retry state (BullMQ runs with `attempts: 1`).
 * Never retries `PERMANENT`, `CANCELLED`, or `UNKNOWN_UNSAFE` errors.
 */
export function evaluateRetryDecision(input: EvaluateRetryDecisionInput): RetryDecision {
  const policy = input.policy ?? DEFAULT_RETRY_POLICY;
  const effectiveMaxAttempts = input.maxAttempts ?? policy.maxAttempts;

  if (!isRetryableErrorClass(input.errorClass)) {
    return { shouldRetry: false, reason: 'NON_RETRYABLE_ERROR' };
  }

  if (input.attemptCount >= effectiveMaxAttempts) {
    return { shouldRetry: false, reason: 'ATTEMPT_BUDGET_EXHAUSTED' };
  }

  const delayMs =
    typeof input.retryAfterMs === 'number' &&
    Number.isFinite(input.retryAfterMs) &&
    input.retryAfterMs > 0
      ? Math.max(policy.baseDelayMs, Math.min(policy.maxDelayMs, Math.round(input.retryAfterMs)))
      : computeRetryDelayMs(input.attemptCount, policy, input.randomFn);
  return {
    shouldRetry: true,
    delayMs,
    nextAttemptAt: new Date(input.nowMs + delayMs),
  };
}
