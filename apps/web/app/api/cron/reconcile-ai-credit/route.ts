import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { getStripe } from '@/lib/stripe/client';
import { sweepUngrantedCredit } from '@/lib/ai-credit/reconcile';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

/**
 * POST /api/cron/reconcile-ai-credit
 *
 * Safety net for prepaid AI credit. Both inline grant paths can miss — webhook
 * delivery is not guaranteed (the production endpoint has been failing signature
 * verification since 2026-06-10), and the checkout return URL only runs if the
 * customer's browser comes back. When both miss, someone has paid for credit
 * they do not have, and nothing else detects it.
 *
 * Grant-only: it never revokes credit, so a Stripe read failure can only delay a
 * grant, never remove one. Idempotent via the UNIQUE stripe_session_id, so a
 * session already granted by either inline path is a no-op.
 *
 * Gated by CRON_SECRET (same pattern as the other crons). Schedule registered in
 * vercel.json: "45 2 * * *" (daily, after the location-addon reconcile).
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-ai-credit-reconcile:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('reconcile-ai-credit', async () => {
    if (!process.env.STRIPE_SECRET_KEY) return ok({ skipped: 'stripe not configured' });
    const result = await sweepUngrantedCredit(createServiceRoleClient(), getStripe());
    return ok(result);
  });
}

// Vercel Cron invokes scheduled paths with GET — without this alias the schedule
// entry in vercel.json would 405 and the sweep would never run.
export { POST as GET };
