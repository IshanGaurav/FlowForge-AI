import { describe, expect, it } from 'vitest';
import {
  InvalidStateTransitionError,
  assertNodeRunTransition,
  assertWorkflowRunTransition,
  canTransitionNodeRun,
  canTransitionWorkflowRun,
  evaluateWorkflowRunFinalStatus,
} from '../state-machines';

describe('execution state machines', () => {
  it('allows legal workflow run transitions and rejects terminal overwrites', () => {
    expect(canTransitionWorkflowRun('QUEUED', 'RUNNING')).toBe(true);
    expect(canTransitionWorkflowRun('QUEUED', 'CANCELLED')).toBe(true);
    expect(canTransitionWorkflowRun('RUNNING', 'SUCCEEDED')).toBe(true);
    expect(canTransitionWorkflowRun('RUNNING', 'CANCEL_REQUESTED')).toBe(true);
    expect(canTransitionWorkflowRun('CANCEL_REQUESTED', 'CANCELLED')).toBe(true);
    expect(canTransitionWorkflowRun('CANCEL_REQUESTED', 'SUCCEEDED')).toBe(false);
    expect(canTransitionWorkflowRun('SUCCEEDED', 'RUNNING')).toBe(false);
    expect(canTransitionWorkflowRun('FAILED', 'QUEUED')).toBe(false);
    expect(canTransitionWorkflowRun('CANCELLED', 'RUNNING')).toBe(false);
    expect(() => assertWorkflowRunTransition('SUCCEEDED', 'FAILED')).toThrow(
      InvalidStateTransitionError,
    );
  });

  it('allows legal node transitions and protects terminal states', () => {
    expect(canTransitionNodeRun('PENDING', 'READY')).toBe(true);
    expect(canTransitionNodeRun('PENDING', 'SKIPPED')).toBe(true);
    expect(canTransitionNodeRun('READY', 'RUNNING')).toBe(true);
    expect(canTransitionNodeRun('RUNNING', 'RETRY_WAIT')).toBe(true);
    expect(canTransitionNodeRun('RETRY_WAIT', 'READY')).toBe(true);
    expect(canTransitionNodeRun('SKIPPED', 'READY')).toBe(false);
    expect(canTransitionNodeRun('SUCCEEDED', 'FAILED')).toBe(false);
    expect(() => assertNodeRunTransition('FAILED', 'RUNNING')).toThrow(InvalidStateTransitionError);
  });

  it('waits for running sibling nodes before finalizing and enforces cancel > fail precedence', () => {
    expect(
      evaluateWorkflowRunFinalStatus({
        currentRunStatus: 'RUNNING',
        stopReason: 'NODE_FAILED',
        nodeStatuses: ['FAILED', 'RUNNING', 'CANCELLED'],
      }),
    ).toBeNull();

    expect(
      evaluateWorkflowRunFinalStatus({
        currentRunStatus: 'RUNNING',
        stopReason: 'NODE_FAILED',
        nodeStatuses: ['FAILED', 'SUCCEEDED', 'CANCELLED'],
      }),
    ).toBe('FAILED');

    expect(
      evaluateWorkflowRunFinalStatus({
        currentRunStatus: 'CANCEL_REQUESTED',
        stopReason: 'USER_CANCELLED',
        nodeStatuses: ['SUCCEEDED', 'RUNNING', 'CANCELLED'],
      }),
    ).toBeNull();

    expect(
      evaluateWorkflowRunFinalStatus({
        currentRunStatus: 'CANCEL_REQUESTED',
        stopReason: 'USER_CANCELLED',
        nodeStatuses: ['SUCCEEDED', 'FAILED', 'CANCELLED'],
      }),
    ).toBe('CANCELLED');

    expect(
      evaluateWorkflowRunFinalStatus({
        currentRunStatus: 'RUNNING',
        stopReason: null,
        nodeStatuses: ['SUCCEEDED', 'SKIPPED', 'SUCCEEDED'],
      }),
    ).toBe('SUCCEEDED');

    expect(
      evaluateWorkflowRunFinalStatus({
        currentRunStatus: 'RUNNING',
        stopReason: null,
        nodeStatuses: ['SUCCEEDED', 'PENDING'],
      }),
    ).toBeNull();
  });
});
