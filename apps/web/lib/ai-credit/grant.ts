import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { logger } from '@/lib/logger';

type ServiceClient = SupabaseClient<Database>;

export interface GrantResult {
  granted: boolean;
  /** True when this session had already been granted. Not an error — it is the
   *  expected outcome whenever both grant paths race. */
  alreadyGranted: boolean;
}

/**
 * Grant purchased AI credit for a completed Stripe Checkout session.
 *
 * Called from TWO places on purpose:
 *   1. the `checkout.session.completed` webhook, and
 *   2. the checkout return URL, which verifies the session server-side.
 *
 * Both paths are load-bearing on their own terms: Stripe webhook delivery is
 * at-least-once and not guaranteed to be timely (or to arrive at all), so the
 * return URL is the fast path and the webhook is the backstop for a customer
 * who closes the tab. Do NOT delete either one — the redundancy is the design,
 * not a workaround. (See the spec for the separate, time-bound note about the
 * production webhook secret.)
 *
 * Exactly-once is enforced by the UNIQUE constraint on `stripe_session_id`, not
 * by checking first and inserting after — a check-then-insert loses the race the
 * two paths are specifically designed to run.
 */
export async function grantPurchasedCredit(
  sb: ServiceClient,
  args: { orgId: string; amountMicros: number; stripeSessionId: string },
): Promise<GrantResult> {
  const { orgId, amountMicros, stripeSessionId } = args;

  const { error } = await sb.from('ai_credit_purchase').insert({
    organization_id: orgId,
    amount_micros: amountMicros,
    stripe_session_id: stripeSessionId,
  });

  if (!error) {
    logger.info('ai credit granted', {
      subsystem: 'web:ai-credit',
      orgId,
      amountMicros,
      stripeSessionId,
    });
    return { granted: true, alreadyGranted: false };
  }

  // 23505 = unique_violation: the other grant path won. That is success.
  if (error.code === '23505') {
    return { granted: false, alreadyGranted: true };
  }

  logger.error('ai credit grant failed', {
    subsystem: 'web:ai-credit',
    orgId,
    amountMicros,
    stripeSessionId,
    error: error.message,
  });
  throw new Error(`Could not grant AI credit: ${error.message}`);
}
