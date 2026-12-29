import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { isWorkspaceLocked } from '@/lib/billing/check';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

/**
 * Lightweight billing-lock probe for the post-payment confirm screen. The
 * /billing/success poller hits this until the workspace is unlocked (the Stripe
 * webhook has flipped billing_status to active), then routes to the dashboard —
 * so a paying user is never bounced back to the paywall by webhook lag.
 */
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);

    const sb = await createClient();
    const { data: org, error } = await sb
      .from('organizations')
      .select('billing_status, trial_ends_at, has_payment_method')
      .eq('id', session.organizationId)
      .maybeSingle();
    // Fail closed (locked) on a read error, but make it observable — a persistently
    // failing probe is what would otherwise strand a paid user on the confirm screen.
    if (error) {
      logger.error('billing status probe: org read failed', {
        organizationId: session.organizationId,
        error: error.message,
      });
    }
    return ok({ locked: org ? isWorkspaceLocked(org) : true });
  } catch (e) {
    return fromError(e);
  }
}
