import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getStripe } from '@/lib/stripe/client';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { grantPurchasedCredit } from '@/lib/ai-credit/grant';
import { readCreditSession } from '@/lib/ai-credit/session';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

/**
 * The webhook-independent grant path.
 *
 * After Checkout, the browser returns to /settings/ai-usage with the session id.
 * This verifies that session directly with Stripe and grants the credit. It
 * exists because webhook delivery is neither immediate nor guaranteed: a
 * customer who has just paid should not wait on it, and should not lose their
 * credit if it never arrives.
 *
 * Both paths insert against the same UNIQUE stripe_session_id, so whichever
 * arrives second is a no-op rather than a double grant.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const raw: unknown = await req.json().catch(() => ({}));
    const sessionId = (raw as { session_id?: unknown }).session_id;
    if (typeof sessionId !== 'string' || !sessionId.startsWith('cs_')) {
      return fail('Invalid checkout session', 422);
    }

    const checkout = await getStripe().checkout.sessions.retrieve(sessionId);

    // Every field that decides whether and what to grant comes from Stripe, not
    // from the browser — the caller supplies only the session id. The verdict
    // itself is shared with the webhook and the reconciliation sweep so the
    // three cannot drift; only the response to each verdict is this route's.
    const verdict = readCreditSession(checkout);

    if (verdict.kind === 'not_credit') {
      return fail('That checkout session is not an AI credit purchase', 422);
    }
    // 202, not 200: the caller must be able to tell "still settling" from
    // "credit is in your account". Delayed-notification methods (ACH, Bacs)
    // redirect back with payment_status 'unpaid' and settle later, so a 200
    // here made the UI announce credit the org did not have.
    if (verdict.kind === 'pending') {
      return ok({ granted: false, pending: true, reason: 'not_paid' }, { status: 202 });
    }

    // A session belonging to another org must never credit this one. Checked
    // before the amount so a foreign session is refused as forbidden whether or
    // not its metadata parses — a missing org_id lands here too.
    const sessionOrgId = checkout.metadata?.organization_id;
    if (sessionOrgId !== session.organizationId) {
      logger.warn('ai credit confirm: session org mismatch', {
        subsystem: 'web:ai-credit',
        callerOrgId: session.organizationId,
        sessionOrgId,
        sessionId,
      });
      return fail('That checkout session belongs to a different organization', 403);
    }

    if (verdict.kind === 'invalid') {
      return fail('That checkout session has an unrecognized amount', 422);
    }

    const result = await grantPurchasedCredit(createServiceRoleClient(), {
      orgId: session.organizationId,
      amountMicros: verdict.amountMicros,
      stripeSessionId: sessionId,
    });

    return ok({ granted: result.granted, alreadyGranted: result.alreadyGranted });
  } catch (err) {
    return fromError(err);
  }
}
