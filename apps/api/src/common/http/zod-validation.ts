import { UnprocessableEntityException } from '@nestjs/common';
import type { z } from 'zod';
import type { ApiErrorDetail } from '@flowforge/contracts';

/**
 * Validates untrusted request payloads or query parameters using Zod without ever
 * reflecting secret values (such as passwords or tokens) into error details.
 */
export function parseZodInput<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
  message = 'Validation failed',
): z.infer<TSchema> {
  const result = schema.safeParse(input);
  if (result.success) {
    return result.data;
  }

  const details: ApiErrorDetail[] = result.error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join('.') : undefined,
    issue:
      issue.code === 'invalid_type' ? `Expected ${issue.expected}` : issue.message.slice(0, 200),
  }));

  throw new UnprocessableEntityException({
    message,
    details,
  });
}
