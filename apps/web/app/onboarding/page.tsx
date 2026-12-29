import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { LocationOnboarding } from '@/components/onboarding/location-onboarding';
import { NEW_WORKSPACE_ALLOWANCE, cameraAllowance } from '@/lib/camera/setup-access';
import { resolveCameraOffer, resolveOnboardingReading } from '@/lib/camera/setup-access-load';
import { getEnv } from '@/lib/env';
import { isBillingPlan } from '@/lib/billing/pricing';
import { cameraEntitlement } from '@/lib/billing/camera-entitlement';
import { isWorkspaceLocked } from '@/lib/billing/check';
import { readVerifiedUser } from '@/lib/auth/verified-user';
import { SessionUnavailableError } from '@/lib/auth/session-unavailable';

interface OrgRow {
  plan: string;
  onboarding_status: string;
  has_payment_method: boolean | null;
  billing_status: string;
  trial_ends_at: string;
}
interface UserRow {
  organization_id: string;
  organizations: OrgRow | OrgRow[] | null;
}

export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<{ plan?: string }>;
}) {
  const supabase = await createClient();
  const user = await readVerifiedUser(supabase);
  if (!user) redirect('/login');
  const requestedPlan = (await searchParams).plan;
  // Signup interest is a navigation hint, never an entitlement or consent to pay.
  const savedPlan: unknown = user.user_metadata?.signup_plan;

  // Disambiguate the embed: organizations has multiple FKs back to users
  // (created_by, deleted_by) on top of users.organization_id → organizations.id,
  // so PostgREST returns 300 Multiple Choices without an explicit hint.
  const select =
    'organization_id, organizations!users_organization_id_fkey(onboarding_status, has_payment_method, plan, billing_status, trial_ends_at)';
  let row: UserRow | null = null;

  try {
    const { data: userScoped } = await supabase
      .from('users')
      .select(select)
      .eq('id', user.id)
      .is('removed_at', null)
      .maybeSingle();
    if (userScoped) row = userScoped;

    if (!row) {
      const admin = createServiceRoleClient();
      const { data: adminRow, error } = await admin
        .from('users')
        .select(select)
        .eq('id', user.id)
        .is('removed_at', null)
        .maybeSingle();
      if (error) throw error;
      if (adminRow) row = adminRow;
    }
  } catch (error) {
    throw new SessionUnavailableError(error);
  }

  // Already finished — straight to the personalized dashboard.
  const org = row && (Array.isArray(row.organizations) ? row.organizations[0] : row.organizations);
  const selectedPlan = isBillingPlan(requestedPlan)
    ? requestedPlan
    : org?.onboarding_status !== 'complete' && isBillingPlan(savedPlan)
      ? savedPlan
      : undefined;
  if (org?.onboarding_status === 'complete') {
    if (selectedPlan && getEnv().BILLING_ENFORCEMENT_ENABLED === 'true' && isWorkspaceLocked(org)) {
      redirect(`/billing/locked?plan=${selectedPlan}`);
    }
    redirect(selectedPlan ? `/settings?tab=billing&plan=${selectedPlan}` : '/dashboard');
  }

  // An assisted workspace already has a real structure. Do not rename its
  // first building or append rooms merely because its onboarding flag is old.
  if (row && org) {
    const { data: existingRoom, error } = await supabase
      .from('rooms')
      .select('id')
      .eq('organization_id', row.organization_id)
      .limit(1)
      .maybeSingle();
    if (error) throw new SessionUnavailableError(error);
    if (existingRoom) redirect('/dashboard');
  }

  // StepItems sizes its no-card photo budget off this — a user with no org yet
  // (still on the identity step) has no card on file either. Only the
  // resolved boolean crosses to the client.
  const hasPaymentMethod = Boolean(org?.has_payment_method);

  // The completion step offers a camera only when this person can set one up
  // today (PM-640): the same gate /camera/connect obeys (allowance, then the
  // setup rollout switch or preview list, WS13-D13), plus a published Desktop
  // that can run a trial camera. A workspace still in onboarding has no room, so
  // no camera holds a slot yet. Only the resolved offer reaches the client.
  const entitlement =
    org && isBillingPlan(org.plan)
      ? cameraEntitlement({
          plan: org.plan,
          extraCameras: 0,
          billingStatus: org.billing_status,
          trialEndsAt: org.trial_ends_at,
          hasPaymentMethod,
        })
      : { capacity: 0, trialEndsAt: null };
  const allowance = org
    ? cameraAllowance({ ...entitlement, allowed: entitlement.capacity > 0 })
    : NEW_WORKSPACE_ALLOWANCE;
  const cameraOffer = await resolveCameraOffer(allowance, user.email);
  // What the setup card says about reading: the Cameras page's answer for an
  // existing workspace, and "not on the facility allowlist yet" for a new one.
  const cameraReading = resolveOnboardingReading(row && org ? row.organization_id : null);
  // Location Spec v1 §3 — the guided flow. Nothing is persisted until the
  // final confirm, which creates the facility + all locations in one transaction,
  // so there is no eager-bootstrap orphan-org path here. The flow's confirm RPC is
  // idempotent, so any legacy mid-flow org is reused rather than duplicated.
  return (
    <LocationOnboarding
      draftKey={`pm-onboarding:${user.id}`}
      hasPaymentMethod={hasPaymentMethod}
      camera={{ offer: cameraOffer, trialOnly: allowance.trialOnly, reading: cameraReading }}
      selectedPlan={selectedPlan}
    />
  );
}
