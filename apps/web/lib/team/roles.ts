/**
 * The three workspace roles and their plain-language capabilities. One source of
 * truth so the invite picker, the member role dropdown, and any view-only hint
 * describe access the same way.
 *
 * Permission model: `manager` and `owner` are equal in power (see
 * `lib/auth/permissions.ts` → `canAdminister`, and the DB `is_owner_or_manager()`).
 * The only boundary that carries weight is staff (view-only) vs. admin.
 */
import type { UserRole } from '@procuremate/shared-types';

/** The role union lives in @procuremate/shared-types (`UserRole`); this is the
 *  team-facing alias. Do not redeclare the literals — reference this one type. */
export type WorkspaceRole = UserRole;

export function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return value === 'owner' || value === 'manager' || value === 'staff';
}

/**
 * One line describing what the role can do, in the owner's/teammate's language.
 *
 * The staff line must keep describing what the capability table ACTUALLY grants
 * (migration 20260728012910). It previously read "view-only… can't make
 * changes", which was wrong in both directions: staff could do everything,
 * because 0029 seeded every capability to every role. Now staff genuinely do
 * day-to-day stock work and genuinely cannot make purchasing or admin
 * decisions — so say that, rather than promise a restriction the code does not
 * enforce.
 */
export const ROLE_DESCRIPTION: Record<WorkspaceRole, string> = {
  owner: 'Full access, including the team, billing, and org settings.',
  manager: 'Full access, including the team, billing, and org settings — same as an owner.',
  staff:
    'Day-to-day stock work: counts, adding and adjusting inventory, and receiving invoices. Can’t approve purchases, manage vendors, or change org settings.',
};
