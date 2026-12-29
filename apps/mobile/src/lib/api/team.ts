import { z } from 'zod';
import { apiRequest } from './client';

export const teamRoleSchema = z.enum(['owner', 'manager', 'staff']);
const teamSchema = z.object({
  members: z.array(
    z.object({
      id: z.string().uuid(),
      email: z.string(),
      name: z.string().nullable(),
      role: teamRoleSchema.nullable(),
      created_at: z.string(),
    }),
  ),
  invitations: z.array(
    z.object({
      id: z.string().uuid(),
      email: z.string(),
      role: teamRoleSchema,
      token: z.string().uuid(),
      invitedAt: z.string(),
      expiresAt: z.string(),
    }),
  ),
});
const inviteReceiptSchema = z.object({
  emailSent: z.boolean(),
  suppressed: z.boolean(),
  acceptUrl: z.string().url().optional(),
});
const updateReceiptSchema = z.object({
  updated: z.boolean().optional(),
  removed: z.boolean().optional(),
  revoked: z.boolean().optional(),
});
export type Team = z.infer<typeof teamSchema>;
export type TeamRole = z.infer<typeof teamRoleSchema>;

export function loadTeam({ signal }: { signal?: AbortSignal } = {}) {
  return apiRequest('/api/mobile/team', teamSchema, { signal });
}
export function inviteMember(email: string, role: 'manager' | 'staff') {
  return apiRequest('/api/mobile/team', inviteReceiptSchema, {
    method: 'POST',
    body: { email, role },
  });
}
export function updateMember(
  input:
    | { user_id: string; role: TeamRole }
    | { user_id: string; remove: true }
    | { revoke_token: string },
) {
  return apiRequest('/api/mobile/team', updateReceiptSchema, { method: 'PATCH', body: input });
}
