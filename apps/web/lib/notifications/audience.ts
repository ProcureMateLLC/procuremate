import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { reviewNoticeAudience } from '@/lib/notifications/review-notice';
import { isRestockPreviewer } from '@/lib/buy/restock-availability';
import { getEnv } from '@/lib/env';

type Service = Pick<SupabaseClient<Database>, 'from'>;

type AlertAudienceTier = 'admin' | 'member' | 'none';

export interface OrgAlertAudience {
  /** `users.id` for everyone who should get the bell row. */
  userIds: string[];
  /** Their addresses, for the email. Same people, by construction. */
  emails: string[];
  /** Which rung of the cascade answered — `none` means nobody is on file at all. */
  tier: AlertAudienceTier;
}

/**
 * Who to tell when an org's site needs attention.
 *
 * Owners and managers first; if an org has none left (the last admin was
 * soft-removed, say) fall back to any active member, because a shelter whose
 * cameras have gone dark is better served by telling a staff nurse than by
 * telling nobody.
 *
 * Returning ids AND emails from ONE query is the point, not a convenience.
 * PM-425: the outage email and the standing bell row resolved their audiences
 * separately with the same predicate, and helper-health used the bell row as its
 * "already told them" ledger. For an org with zero admins, the ledger write
 * silently no-op'd — so the transition guard could never arm, and the cron
 * re-alerted every 15 minutes forever. Both sides now read this, so the ledger
 * can only be unwritable when there is genuinely no one to write it for.
 */
export async function loadOrgAlertAudience(
  service: Service,
  orgId: string,
): Promise<OrgAlertAudience> {
  const { data, error } = await service
    .from('users')
    .select('id, email, role')
    .eq('organization_id', orgId)
    .is('removed_at', null);
  if (error) throw new Error(error.message);

  const members = (data ?? []) as { id: string; email: string | null; role: string }[];
  const admins = members.filter((m) => m.role === 'owner' || m.role === 'manager');
  const chosen = admins.length > 0 ? admins : members;
  const withEmail = chosen.filter((m) => Boolean(m.email));

  if (withEmail.length === 0) return { userIds: [], emails: [], tier: 'none' };
  return {
    userIds: withEmail.map((m) => m.id),
    emails: withEmail.map((m) => m.email!),
    tier: admins.length > 0 ? 'admin' : 'member',
  };
}

/**
 * Who gets the review-queue notice: every active member whose role can answer
 * camera cards (`reviewNoticeAudience`). The roles come from `role_capabilities`,
 * the table the review RPCs' `role_has_capability(…, 'vision.accept')` reads, so
 * the notice and the right to answer it cannot drift apart. Bell rows only, so no
 * email is needed. Deliberately separate from `loadOrgAlertAudience`: outage alerts
 * stay with owners and managers. Throws on either read failure.
 */
export async function loadReviewNoticeAudience(service: Service, orgId: string): Promise<string[]> {
  const [members, grants] = await Promise.all([
    service.from('users').select('id, role').eq('organization_id', orgId).is('removed_at', null),
    service
      .from('role_capabilities')
      .select('role')
      .eq('capability', 'vision.accept')
      .eq('granted', true),
  ]);
  if (members.error) throw new Error(members.error.message);
  if (grants.error) throw new Error(grants.error.message);
  return reviewNoticeAudience(
    members.data ?? [],
    (grants.data ?? []).map((grant) => grant.role),
  );
}

/** One person who holds the low-stock notice, and which link they get. */
export interface LowStockRecipient {
  userId: string;
  email: string | null;
  /**
   * Owners and managers who can use Restock get the cart link; cart and order
   * writes refuse staff, so everyone else gets the item instead.
   */
  canRestock: boolean;
  /**
   * Owners and managers only. The email's one-click unsubscribe turns
   * `notify_low_stock` off for the whole organization, so it goes to the people who
   * may change that switch in Settings anyway, never to staff.
   */
  getsEmail: boolean;
}

/**
 * Pure: everyone whose role keeps counts (`inventory.adjust`, staff included by
 * default) holds the low-stock notice, because the person at the shelf is the one
 * who sees it first. Who may also buy is decided per person by `canRestock`.
 */
export function lowStockAudience(
  members: readonly { id: string; email: string | null; role: string }[],
  countingRoles: readonly string[],
  canRestock: (member: { email: string | null; role: string }) => boolean,
): LowStockRecipient[] {
  const roles = new Set(countingRoles);
  const seen = new Set<string>();
  const audience: LowStockRecipient[] = [];
  for (const member of members) {
    if (!roles.has(member.role) || seen.has(member.id)) continue;
    seen.add(member.id);
    audience.push({
      userId: member.id,
      email: member.email,
      canRestock: canRestock(member),
      getsEmail: member.role === 'owner' || member.role === 'manager',
    });
  }
  return audience;
}

/**
 * Who gets the low-stock notice (bell and email): every active member whose role
 * holds `inventory.adjust` in `role_capabilities`. Restock access is the same rule
 * the routes enforce: an owner or manager (the cart and order writes' role line) who passes
 * `requireRestockAccess`'s switch-or-allowlist (`isRestockPreviewer`). Throws on a
 * failed read.
 */
export async function loadLowStockAudience(
  service: Service,
  orgId: string,
): Promise<LowStockRecipient[]> {
  const [members, grants] = await Promise.all([
    service
      .from('users')
      .select('id, email, role')
      .eq('organization_id', orgId)
      .is('removed_at', null),
    service
      .from('role_capabilities')
      .select('role')
      .eq('capability', 'inventory.adjust')
      .eq('granted', true),
  ]);
  if (members.error) throw new Error(members.error.message);
  if (grants.error) throw new Error(grants.error.message);
  const allowlist = getEnv().RESTOCK_PREVIEW_EMAILS;
  return lowStockAudience(
    members.data ?? [],
    (grants.data ?? []).map((grant) => grant.role),
    (member) =>
      (member.role === 'owner' || member.role === 'manager') &&
      isRestockPreviewer(member.email, allowlist),
  );
}
