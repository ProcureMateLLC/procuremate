import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { BILLING_PLANS, PLAN_IDS, monthlyPlanUsd } from '@/lib/billing/pricing';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';
import { getStripe } from '@/lib/stripe/client';
import { buildPlanUpdate, validatePlanPrices } from '@/lib/stripe/plan-subscription';
import { syncSubscriptionPlan } from '@/lib/stripe/subscription-sync';
import { hasSubscriptionPaymentSource } from '@/lib/stripe/payment-source';

const schema = z.object({
  plan: z.enum(PLAN_IDS),
  extraCameras: z.number().int().min(0).max(999),
  acceptedDisclosure: z.literal(true),
  disclosureVersion: z.literal(AUTO_RENEWAL_DISCLOSURE_VERSION),
});

/** Change one existing subscription, never create a replacement for a paying customer. */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role))
      return fail('Only an owner or manager can change billing.', 403);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const selection = schema.parse(await req.json());
    if (selection.plan === 'starter' && selection.extraCameras !== 0)
      return fail('Choose Pro to add cameras.', 422);
    const sb = await createClient();
    const camera = await loadCameraPlanAccess(sb, session.organizationId);
    // An unexpired trial keeps its one camera whichever plan is chosen.
    const newAllowance = Math.max(
      camera.trialEndsAt ? 1 : 0,
      BILLING_PLANS[selection.plan].includedCameras + selection.extraCameras,
    );
    if (camera.allocated > newAllowance) {
      return fail(
        'Disconnect cameras above the new allowance in Cameras before changing your plan.',
        409,
        'camera_capacity',
      );
    }
    const { data: org, error } = await sb
      .from('organizations')
      .select('stripe_customer_id')
      .eq('id', session.organizationId)
      .single();
    if (error || !org?.stripe_customer_id)
      return fail('Add a payment method to choose your plan.', 409, 'checkout_required');
    const stripe = getStripe();
    const prices = await validatePlanPrices(stripe, selection);
    const subscriptions = await stripe.subscriptions.list({
      customer: org.stripe_customer_id,
      status: 'all',
      limit: 100,
    });
    const live = subscriptions.data.filter(
      (sub) =>
        ['active', 'trialing'].includes(sub.status) &&
        sub.metadata.organization_id === session.organizationId,
    );
    if (subscriptions.has_more || live.length !== 1)
      return fail(
        'Please resolve your current subscription in Manage billing before changing plans.',
        409,
      );
    const sub = live[0]!;
    if (sub.schedule || sub.cancel_at_period_end)
      return fail('Resume your subscription in Manage billing before changing plans.', 409);
    if (!(await hasSubscriptionPaymentSource(sub))) {
      return fail('Add a payment method to choose your plan.', 409, 'checkout_required');
    }
    const updated = await stripe.subscriptions.update(
      sub.id,
      buildPlanUpdate(sub, selection, prices, {
        acceptedAt: new Date().toISOString(),
        version: AUTO_RENEWAL_DISCLOSURE_VERSION,
      }),
    );
    // If delivery fails, the signed webhook retries this same entitlement writer.
    await syncSubscriptionPlan(createServiceRoleClient(), updated, session.organizationId);
    return ok({
      plan: selection.plan,
      extraCameras: selection.extraCameras,
      monthlyUsd: monthlyPlanUsd(selection.plan, selection.extraCameras),
    });
  } catch (error) {
    return fromError(error);
  }
}
