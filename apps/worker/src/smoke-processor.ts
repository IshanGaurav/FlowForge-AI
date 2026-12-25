import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import {
  SmokeTestJobPayloadSchema,
  SmokeTestJobResultSchema,
  type SmokeTestJobPayload,
  type SmokeTestJobResult,
} from '@flowforge/contracts';

export const FORCE_FAILURE_SENTINEL = '__FORCE_FAILURE__';

export function computeSmokeChecksum(testId: string, message: string): string {
  return createHash('sha256').update(`${testId}:${message}`).digest('hex');
}

export async function processSmokeJob(
  job: Job<SmokeTestJobPayload, SmokeTestJobResult>,
  workerId: string,
): Promise<SmokeTestJobResult> {
  const payload = SmokeTestJobPayloadSchema.parse(job.data);

  if (payload.message === FORCE_FAILURE_SENTINEL) {
    throw new Error('Smoke test job intentionally failed for failure-observability check');
  }

  const result: SmokeTestJobResult = {
    testId: payload.testId,
    processedMessage: payload.message.toUpperCase(),
    checksum: computeSmokeChecksum(payload.testId, payload.message),
    workerId,
    processedAt: new Date().toISOString(),
  };

  return SmokeTestJobResultSchema.parse(result);
}
