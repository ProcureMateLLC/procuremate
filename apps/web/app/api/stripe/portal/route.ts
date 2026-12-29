import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getStripe } from '@/lib/stripe/client';
import { createClient } from '@/lib/supabase/server';
import { getCanonicalOrigin } from '@/lib/url/origin';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

/**
 * Returns a Stripe Customer Portal URL for an admin (owner or manager) to manage
 * the subscription, payment method, and invoices.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) return fail('You don’t have access to manage billing', 403);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const supabase = await createClient();
    const { data: org } = await supabase
      .from('organizations')
      .select('stripe_customer_id')
      .eq('id', session.organizationId)
      .maybeSingle();
    if (!org?.stripe_customer_id) {
      return fail('No Stripe customer for this org yet — start a checkout first', 400);
    }

    const portal = await getStripe().billingPortal.sessions.create({
      customer: org.stripe_customer_id,
      // Land back on the billing tab (a still-locked org is bounced to the paywall
      // by the app-shell gate, which is where it came from).
      return_url: `${getCanonicalOrigin(req)}/settings?tab=billing`,
    });
    return ok({ url: portal.url });
  } catch (err) {
    return fromError(err);
  }
}
