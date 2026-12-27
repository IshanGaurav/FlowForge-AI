import { z } from 'zod';
import { UuidSchema } from './identifiers';

export const CredentialTypeSchema = z.enum([
  'GITHUB_APP_INSTALLATION',
  'GITHUB_TOKEN',
  'GITHUB_WEBHOOK_SECRET',
  'SLACK_BOT_TOKEN',
  'SLACK_WEBHOOK',
  'HTTP_BEARER',
  'HTTP_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
]);

export type CredentialType = z.infer<typeof CredentialTypeSchema>;

export const GITHUB_REPO_PATTERN = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

const SafeHostPattern = /^[a-zA-Z0-9.-]+$/;

export const CredentialMetadataSchema = z
  .object({
    allowedRepos: z
      .array(z.string().trim().regex(GITHUB_REPO_PATTERN, 'Expected owner/repo format'))
      .max(25)
      .optional(),
    installationId: z
      .string()
      .trim()
      .regex(/^\d+$/, 'Installation ID must be numeric')
      .max(32)
      .optional(),
    appId: z.string().trim().regex(/^\d+$/, 'App ID must be numeric').max(32).optional(),
    allowedChannels: z.array(z.string().trim().min(1).max(80)).max(25).optional(),
    allowedHosts: z
      .array(z.string().trim().toLowerCase().regex(SafeHostPattern, 'Invalid hostname'))
      .max(25)
      .optional(),
    headerName: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9-]+$/, 'Invalid HTTP header name')
      .max(64)
      .optional(),
    description: z.string().max(240).optional(),
  })
  .strict();

export type CredentialMetadata = z.infer<typeof CredentialMetadataSchema>;

/**
 * Write-only discriminated secret payload schemas for supported Phase 6 credential types.
 * Never persisted in plaintext and never returned to any API consumer or browser user.
 */
export const GitHubAppSecretSchema = z
  .object({
    appId: z.string().trim().regex(/^\d+$/).max(32),
    installationId: z.string().trim().regex(/^\d+$/).max(32),
    privateKeyPem: z.string().min(64).max(16_384),
  })
  .strict();

export const GitHubTokenSecretSchema = z
  .object({
    token: z.string().min(8).max(512),
  })
  .strict();

export const GitHubWebhookSecretSchema = z
  .object({
    secret: z.string().min(16).max(512),
  })
  .strict();

export const SlackBotTokenSecretSchema = z
  .object({
    botToken: z.string().min(12).max(512),
  })
  .strict();

export const SlackWebhookSecretSchema = z
  .object({
    webhookUrl: z.string().url().max(1024),
  })
  .strict();

export const HttpBearerSecretSchema = z
  .object({
    token: z.string().min(1).max(2048),
  })
  .strict();

export const HttpApiKeySecretSchema = z
  .object({
    headerName: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9-]+$/)
      .max(64)
      .default('X-API-Key'),
    headerValue: z.string().min(1).max(2048),
  })
  .strict();

export const GeminiApiKeySecretSchema = z
  .object({
    apiKey: z.string().trim().min(16).max(512),
  })
  .strict();

export const GroqApiKeySecretSchema = z
  .object({
    apiKey: z.string().trim().min(16).max(512),
  })
  .strict();

export function getSecretSchemaForCredentialType(type: CredentialType): z.ZodType {
  switch (type) {
    case 'GITHUB_APP_INSTALLATION':
      return GitHubAppSecretSchema;
    case 'GITHUB_TOKEN':
      return GitHubTokenSecretSchema;
    case 'GITHUB_WEBHOOK_SECRET':
      return GitHubWebhookSecretSchema;
    case 'SLACK_BOT_TOKEN':
      return SlackBotTokenSecretSchema;
    case 'SLACK_WEBHOOK':
      return SlackWebhookSecretSchema;
    case 'HTTP_BEARER':
      return HttpBearerSecretSchema;
    case 'HTTP_API_KEY':
      return HttpApiKeySecretSchema;
    case 'GEMINI_API_KEY':
      return GeminiApiKeySecretSchema;
    case 'GROQ_API_KEY':
      return GroqApiKeySecretSchema;
  }
}

export const CreateCredentialRequestSchema = z
  .object({
    type: CredentialTypeSchema,
    label: z.string().trim().min(2).max(120),
    isFixture: z.boolean().default(false),
    metadata: CredentialMetadataSchema.default({}),
    secret: z.record(z.string(), z.unknown()),
  })
  .strict();

export const UpdateCredentialRequestSchema = z
  .object({
    label: z.string().trim().min(2).max(120).optional(),
    metadata: CredentialMetadataSchema.optional(),
    secret: z.record(z.string(), z.unknown()).optional(),
    reEncryptWithActiveKey: z.boolean().optional(),
  })
  .strict();

export const CredentialSummarySchema = z.object({
  id: UuidSchema,
  workspaceId: UuidSchema,
  type: CredentialTypeSchema,
  label: z.string(),
  keyVersion: z.string(),
  isFixture: z.boolean(),
  metadata: CredentialMetadataSchema,
  lastTestStatus: z.string().nullable(),
  lastTestedAt: z.string().datetime().nullable(),
  revokedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/**
 * Narrow safe metadata projection exposed to EDITOR/VIEWER users when choosing
 * credential references in the visual workflow studio.
 */
export const CredentialReferenceSchema = z.object({
  id: UuidSchema,
  type: CredentialTypeSchema,
  label: z.string(),
  isFixture: z.boolean(),
  revokedAt: z.string().datetime().nullable(),
});

export const CredentialTestResultSchema = z.object({
  ok: z.boolean(),
  mode: z.enum(['live', 'fixture']),
  status: z.enum(['connected', 'failed', 'unsupported_live_check']),
  message: z.string(),
  testedAt: z.string().datetime(),
});

export const COMPATIBLE_CREDENTIAL_TYPES_BY_NODE: Readonly<
  Record<string, readonly CredentialType[]>
> = {
  webhookTrigger: ['GITHUB_WEBHOOK_SECRET'],
  githubRead: ['GITHUB_APP_INSTALLATION', 'GITHUB_TOKEN'],
  githubAction: ['GITHUB_APP_INSTALLATION', 'GITHUB_TOKEN'],
  slackNotify: ['SLACK_BOT_TOKEN', 'SLACK_WEBHOOK'],
  httpRequest: ['HTTP_BEARER', 'HTTP_API_KEY'],
  aiAgent: ['GEMINI_API_KEY', 'GROQ_API_KEY'],
};

export type CreateCredentialRequest = z.infer<typeof CreateCredentialRequestSchema>;
export type UpdateCredentialRequest = z.infer<typeof UpdateCredentialRequestSchema>;
export type CredentialSummary = z.infer<typeof CredentialSummarySchema>;
export type CredentialReference = z.infer<typeof CredentialReferenceSchema>;
export type CredentialTestResult = z.infer<typeof CredentialTestResultSchema>;
