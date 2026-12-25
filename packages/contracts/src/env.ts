import type { z } from 'zod';

export interface EnvIssueSummary {
  field: string;
  message: string;
}

/**
 * Thrown when environment variable validation fails.
 * Never includes raw environment values, passwords, tokens, or connection URLs.
 */
export class EnvValidationError extends Error {
  public readonly serviceName: string;
  public readonly issues: readonly EnvIssueSummary[];

  constructor(serviceName: string, issues: readonly EnvIssueSummary[]) {
    const formatted = issues.map((item) => `  - ${item.field}: ${item.message}`).join('\n');
    super(`Invalid environment configuration for ${serviceName}:\n${formatted}`);
    this.name = 'EnvValidationError';
    this.serviceName = serviceName;
    this.issues = issues;
  }
}

/**
 * Validates raw environment variables using a Zod schema without ever leaking
 * raw secret values into error messages.
 */
export function parseEnv<TSchema extends z.ZodType>(
  schema: TSchema,
  rawEnv: Record<string, string | undefined>,
  serviceName: string,
): z.infer<TSchema> {
  const result = schema.safeParse(rawEnv);
  if (result.success) {
    return result.data;
  }

  const issues: EnvIssueSummary[] = result.error.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join('.') : '<root>';
    // Zod error messages may occasionally quote nothing sensitive for standard checks,
    // but we strip any accidental value reflection for safety.
    const safeMessage =
      issue.code === 'invalid_type'
        ? `Expected ${issue.expected}`
        : issue.message.replace(/(postgres(?:ql)?|rediss?):\/\/[^\s"']+/gi, '[REDACTED_URL]');
    return { field, message: safeMessage };
  });

  throw new EnvValidationError(serviceName, issues);
}
