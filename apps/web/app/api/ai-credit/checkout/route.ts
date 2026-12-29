import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getStripe } from '@/lib/stripe/client';
import { ensureStripeCustomer } from '@/lib/stripe/customer';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { getCanonicalOrigin } from '@/lib/url/origin';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { isCreditPack, packAmountCents, AI_CREDIT_SESSION_KIND } from '@/lib/ai-credit/packs';

export const dynamic = 'force-dynamic';

/**
 * PAYMENT-mode Checkout for a one-off prepaid AI credit pack.
 *
 * Deliberately not subscription mode: this is a top-up, not a recurring charge,
 * and the credit it grants never expires. The org's base plan (and the $10/month
 * of AI included in it) is untouched.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) return fail('You don’t have access to buy credit', 403);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const raw: unknown = await req.json().catch(() => ({}));
    const amountMicros = (raw as { amount_micros?: unknown }).amount_micros;
    // Allowlisted, never taken from the request: the amount drives a real charge.
    if (!isCreditPack(amountMicros)) return fail('Unknown credit pack', 422);

    const sb = createServiceRoleClient();
    const customerId = await ensureStripeCustomer(
      sb,
      session.organizationId,
      session.email,
      session.organizationName,
    );

    const origin = getCanonicalOrigin(req);
    const dollars = amountMicros / 1_000_000;

    const checkout = await getStripe().checkout.sessions.create({
      mode: 'payment',
      customer: customerId,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: packAmountCents(amountMicros),
            product_data: {
              name: `$${dollars} AI credit`,
              description: 'Prepaid AI credit. Never expires; used after your monthly included AI.',
            },
          },
        },
      ],
      // Read back by both grant paths. amount_micros travels with the session so
      // neither path has to trust a number from the browser.
      metadata: {
        kind: AI_CREDIT_SESSION_KIND,
        organization_id: session.organizationId,
        amount_micros: String(amountMicros),
      },
      // The return URL grants too, so a customer whose webhook never fires still
      // gets their credit — see lib/ai-credit/grant.ts.
      success_url: `${origin}/settings/ai-usage?credit_session={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/settings/ai-usage`,
    });

    if (!checkout.url) return fail('Stripe did not return a checkout URL', 502);
    return ok({ url: checkout.url });
  } catch (err) {
    return fromError(err);
  }
}
