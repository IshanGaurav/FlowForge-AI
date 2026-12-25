import { describe, expect, it } from 'vitest';
import {
  ApiErrorEnvelopeSchema,
  LivenessResponseSchema,
  MembershipRoleSchema,
  NodeIdSchema,
  NodeRunStatusSchema,
  PaginationQuerySchema,
  ReadinessResponseSchema,
  SmokeTestJobPayloadSchema,
  SmokeTestJobResultSchema,
  UuidSchema,
  WorkflowRunStatusSchema,
  WorkspaceSlugSchema,
} from '../index';

describe('@flowforge/contracts', () => {
  it('validates UUIDs, node IDs, and workspace slugs', () => {
    expect(UuidSchema.safeParse('550e8400-e29b-41d4-a716-446655440000').success).toBe(true);
    expect(UuidSchema.safeParse('not-a-uuid').success).toBe(false);

    expect(NodeIdSchema.safeParse('node_01-start').success).toBe(true);
    expect(NodeIdSchema.safeParse('-invalid').success).toBe(false);
    expect(NodeIdSchema.safeParse('has spaces').success).toBe(false);

    expect(WorkspaceSlugSchema.safeParse('flowforge-dev').success).toBe(true);
    expect(WorkspaceSlugSchema.safeParse('FlowForge_Dev').success).toBe(false);
    expect(WorkspaceSlugSchema.safeParse('ab').success).toBe(false);
  });

  it('validates enums for roles, run statuses, and node statuses', () => {
    expect(MembershipRoleSchema.options).toEqual(['OWNER', 'EDITOR', 'APPROVER', 'VIEWER']);
    expect(WorkflowRunStatusSchema.safeParse('NEEDS_REVIEW').success).toBe(true);
    expect(WorkflowRunStatusSchema.safeParse('UNKNOWN').success).toBe(false);
    expect(NodeRunStatusSchema.safeParse('WAITING_APPROVAL').success).toBe(true);
  });

  it('validates pagination defaults and bounds', () => {
    const defaults = PaginationQuerySchema.parse({});
    expect(defaults).toEqual({ limit: 20 });

    const coerced = PaginationQuerySchema.parse({ cursor: 'abc123', limit: '50' });
    expect(coerced).toEqual({ cursor: 'abc123', limit: 50 });

    expect(PaginationQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(PaginationQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
  });

  it('validates API error envelope and health schemas', () => {
    const error = ApiErrorEnvelopeSchema.safeParse({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Dependency unavailable',
        requestId: 'req-12345678',
      },
    });
    expect(error.success).toBe(true);

    const live = LivenessResponseSchema.safeParse({
      status: 'ok',
      service: '@flowforge/api',
      version: '0.1.0',
      timestamp: '2026-12-25T12:00:00.000Z',
      uptimeSeconds: 12.5,
    });
    expect(live.success).toBe(true);

    const ready = ReadinessResponseSchema.safeParse({
      status: 'unavailable',
      service: '@flowforge/api',
      version: '0.1.0',
      timestamp: '2026-12-25T12:00:00.000Z',
      dependencies: {
        postgres: { status: 'up', latencyMs: 3 },
        valkey: { status: 'down', message: 'Valkey unreachable' },
      },
    });
    expect(ready.success).toBe(true);
  });

  it('validates BullMQ smoke-test job payload and result contracts', () => {
    const payload = SmokeTestJobPayloadSchema.safeParse({
      testId: '550e8400-e29b-41d4-a716-446655440000',
      message: 'hello',
      requestedAt: '2026-12-25T12:00:00.000Z',
    });
    expect(payload.success).toBe(true);

    const result = SmokeTestJobResultSchema.safeParse({
      testId: '550e8400-e29b-41d4-a716-446655440000',
      processedMessage: 'HELLO',
      checksum: 'a'.repeat(64),
      workerId: 'smoke-worker-1',
      processedAt: '2026-12-25T12:00:01.000Z',
    });
    expect(result.success).toBe(true);
    expect(
      SmokeTestJobResultSchema.safeParse({
        testId: '550e8400-e29b-41d4-a716-446655440000',
        processedMessage: 'HELLO',
        checksum: 'short',
        workerId: 'smoke-worker-1',
        processedAt: '2026-12-25T12:00:01.000Z',
      }).success,
    ).toBe(false);
  });
});
