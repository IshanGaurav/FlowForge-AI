import { z } from 'zod';
import { EmailSchema } from './auth';
import { MembershipRoleSchema } from './enums';
import { UserIdSchema, WorkspaceIdSchema, WorkspaceSlugSchema } from './identifiers';

export const WorkspaceNameSchema = z
  .string()
  .trim()
  .min(2, 'Workspace name must be at least 2 characters')
  .max(120, 'Workspace name must not exceed 120 characters');

export const CreateWorkspaceSchema = z.object({
  name: WorkspaceNameSchema,
  slug: WorkspaceSlugSchema.optional(),
});

export const UpdateWorkspaceSchema = z
  .object({
    name: WorkspaceNameSchema.optional(),
    slug: WorkspaceSlugSchema.optional(),
  })
  .refine((data) => data.name !== undefined || data.slug !== undefined, {
    message: 'At least one field (name or slug) must be provided',
  });

export const WorkspaceDetailSchema = z.object({
  id: WorkspaceIdSchema,
  name: z.string(),
  slug: WorkspaceSlugSchema,
  role: MembershipRoleSchema,
  memberCount: z.number().int().nonnegative(),
  workflowCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const AddMemberSchema = z
  .object({
    userId: UserIdSchema.optional(),
    email: EmailSchema.optional(),
    role: MembershipRoleSchema,
  })
  .refine((data) => (data.userId !== undefined) !== (data.email !== undefined), {
    message: 'Provide either userId or email (not both)',
  });

export const UpdateMemberRoleSchema = z.object({
  role: MembershipRoleSchema,
});

export const WorkspaceMemberSchema = z.object({
  id: z.uuid(),
  workspaceId: WorkspaceIdSchema,
  userId: UserIdSchema,
  email: z.string().email(),
  role: MembershipRoleSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceSchema>;
export type UpdateWorkspaceRequest = z.infer<typeof UpdateWorkspaceSchema>;
export type WorkspaceDetail = z.infer<typeof WorkspaceDetailSchema>;
export type AddMemberRequest = z.infer<typeof AddMemberSchema>;
export type UpdateMemberRoleRequest = z.infer<typeof UpdateMemberRoleSchema>;
export type WorkspaceMember = z.infer<typeof WorkspaceMemberSchema>;
