import { redirect } from 'next/navigation';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { loadCreditState } from '@/lib/ai-credit/balance-load';
import { SettingsClient, type Member, type SettingsBootstrap } from './settings-client';
import { getMinSavingsPct, getOptimizationMode } from '@/lib/recommendations/reads';
import { isBillingStatus } from '@/lib/billing/status';
import { logger } from '@/lib/logger';
import { loadPendingInvites } from '@/lib/team/invitations-load';
import { loadTeamMembers } from '@/lib/team/members-load';
import { loadDefaultCard } from '@/lib/stripe/payment-method';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { listBuildings } from '@/lib/locations/building-reads';

export const dynamic = 'force-dynamic';

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  // Cameras now live beside rooms and inventory, where their work appears. Keep
  // old bookmarks useful without maintaining a second, stale management pane.
  if ((await searchParams).tab === 'cameras') redirect('/settings/cameras');

  const session = await requireSession();
  const supabase = await createClient();

  const [{ data: org }, users, credit, mode, minSavingsPct, pendingInvites, buildings] =
    await Promise.all([
      supabase.from('organizations').select('*').eq('id', session.organizationId).maybeSingle(),
      loadTeamMembers(supabase, session.organizationId),
      loadCreditState(supabase, session.organizationId),
      getOptimizationMode(supabase, session.organizationId),
      getMinSavingsPct(supabase, session.organizationId),
      loadPendingInvites(supabase, session.organizationId),
      listBuildings(supabase, session.organizationId),
    ]);
  const buildingsList = buildings.map((b) => ({ id: b.id, name: b.name }));

  // Show the card on file (Stripe lookup) so an admin who added one sees it
  // saved — setup-mode checkout never surfaces this. Best-effort: a Stripe blip
  // must not break the settings page — but it is logged, because a rotated key
  // would otherwise look exactly like "no card" forever.
  const card =
    org?.stripe_customer_id && canAdminister(session.role)
      ? await loadDefaultCard(org.stripe_customer_id).catch((err: unknown) => {
          logger.warn('settings: default card lookup failed', {
            organizationId: session.organizationId,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        })
      : null;

  const members: Member[] = users.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role ?? 'staff',
    created_at: u.created_at,
  }));

  const bootstrap: SettingsBootstrap = {
    orgName: session.organizationName,
    orgRow: {
      name: org?.name ?? session.organizationName,
      address: org?.address ?? '',
      tax_id: org?.tax_id ?? '',
      capacity: org?.capacity ?? 0,
    },
    members,
    pendingInvites,
    currentUserId: session.userId,
    canManageTeam: canAdminister(session.role),
    canManageOrg: canAdminister(session.role),
    canRemoveMembers: session.role === 'owner',
    buildings: buildingsList,
    hubLocationId: org?.hub_location_id ?? null,
    aiUsage: {
      includedUsedMicros: credit.includedUsedMicros,
      includedMicros: credit.includedMicros,
      pctUsed: credit.pctUsed,
    },
    optimizationMode: mode,
    aiBehavior: {
      minSavingsPct,
      notifyDailySummary: org?.notify_daily_summary ?? false,
    },
    billing: {
      ...(await loadBillingPlan(supabase, session.organizationId)),
      status: isBillingStatus(org?.billing_status) ? org.billing_status : 'trialing',
      trialEndsAt: org?.trial_ends_at ?? null,
      canManage: canAdminister(session.role),
      hasPaymentMethod: Boolean(org?.has_payment_method),
      card,
    },
  };

  return <SettingsClient bootstrap={bootstrap} />;
}
