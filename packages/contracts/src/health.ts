import { z } from 'zod';
import { DependencyStatusSchema } from './enums';

export const DependencyHealthSchema = z.object({
  status: DependencyStatusSchema,
  latencyMs: z.number().nonnegative().optional(),
  message: z.string().min(1).max(256).optional(),
});

export const LivenessResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string().min(1),
  version: z.string().min(1),
  timestamp: z.string().min(1),
  uptimeSeconds: z.number().nonnegative(),
});

export const ReadinessResponseSchema = z.object({
  status: z.enum(['ready', 'unavailable']),
  service: z.string().min(1),
  version: z.string().min(1),
  timestamp: z.string().min(1),
  dependencies: z.object({
    postgres: DependencyHealthSchema,
    valkey: DependencyHealthSchema,
  }),
});

export type DependencyHealth = z.infer<typeof DependencyHealthSchema>;
export type LivenessResponse = z.infer<typeof LivenessResponseSchema>;
export type ReadinessResponse = z.infer<typeof ReadinessResponseSchema>;
