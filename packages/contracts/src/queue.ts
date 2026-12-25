import { z } from 'zod';
import { UuidSchema } from './identifiers';

export const INFRA_SMOKE_QUEUE_NAME = 'flowforge-infra-smoke';
export const INFRA_SMOKE_JOB_NAME = 'infra-smoke-test';

export const SmokeTestJobPayloadSchema = z.object({
  testId: UuidSchema,
  message: z.string().min(1).max(512),
  requestedAt: z.string().min(1),
});

export const SmokeTestJobResultSchema = z.object({
  testId: UuidSchema,
  processedMessage: z.string().min(1).max(512),
  checksum: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]{64}$/),
  workerId: z.string().min(1).max(128),
  processedAt: z.string().min(1),
});

export type SmokeTestJobPayload = z.infer<typeof SmokeTestJobPayloadSchema>;
export type SmokeTestJobResult = z.infer<typeof SmokeTestJobResultSchema>;
