import type { WorkspaceRole } from '@/lib/team/roles';

/**
 * The single admin boundary for the app: everyone who is not `staff`.
 *
 * `manager` and `owner` are intentionally equal in power — an owner is just the
 * account creator; a manager can do everything an owner can (team, billing, org
 * settings, locations, inventory). The only distinction that carries permission
 * weight is staff (view-only) vs. admin (owner/manager). Route handlers, server
 * pages, and the DB (`is_owner_or_manager()`) all gate on this same line.
 *
 * Keep in sync with the DB helper `public.is_owner_or_manager()` and the RLS
 * policies / RPCs that call it.
 */
export function canAdminister(role: WorkspaceRole): boolean {
  return role !== 'staff';
}
