import { z } from 'zod';
import { MembershipRoleSchema } from './enums';
import { UserIdSchema, WorkspaceIdSchema, WorkspaceSlugSchema } from './identifiers';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export const EmailSchema = z
  .string()
  .trim()
  .min(3, 'Email is required')
  .max(320, 'Email must not exceed 320 characters')
  .email('Must be a valid email address')
  .transform((value) => value.toLowerCase());

/**
 * Validates password bounds without silently truncating passwords.
 * Minimum 12 chars aligned with modern OWASP guidance.
 */
export const PasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Password must not exceed ${PASSWORD_MAX_LENGTH} characters`);

export const RegisterRequestSchema = z.object({
  email: EmailSchema,
  password: PasswordSchema,
  workspaceName: z
    .string()
    .trim()
    .min(2, 'Workspace name must be at least 2 characters')
    .max(120, 'Workspace name must not exceed 120 characters')
    .optional(),
});

export const LoginRequestSchema = z.object({
  email: EmailSchema,
  password: z
    .string()
    .min(1, 'Password is required')
    .max(PASSWORD_MAX_LENGTH, `Password must not exceed ${PASSWORD_MAX_LENGTH} characters`),
});

export const AuthUserSchema = z.object({
  id: UserIdSchema,
  email: z.string().email(),
  createdAt: z.string(),
});

export const AuthWorkspaceSummarySchema = z.object({
  id: WorkspaceIdSchema,
  name: z.string(),
  slug: WorkspaceSlugSchema,
  role: MembershipRoleSchema,
  createdAt: z.string(),
});

export const AuthMeResponseSchema = z.object({
  user: AuthUserSchema,
  workspaces: z.array(AuthWorkspaceSummarySchema),
  csrfToken: z.string().min(16),
  sessionExpiresAt: z.string(),
});

export const LogoutResponseSchema = z.object({
  ok: z.literal(true),
});

export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;
export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type AuthUser = z.infer<typeof AuthUserSchema>;
export type AuthWorkspaceSummary = z.infer<typeof AuthWorkspaceSummarySchema>;
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;
