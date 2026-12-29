import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok, failInternal } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { runUrgencySweep } from '@/lib/buy-agent/engine';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * POST /api/cron/urgency-sweep
 *
 * Runs Stage 1 (urgency sweep) for all non-deleted orgs. No AI calls — fast enough
 * to run every 30 minutes. Gated by CRON_SECRET (same pattern as other cron routes).
 *
 * Add to vercel.json: { "path": "/api/cron/urgency-sweep", "schedule": "*\/30 * * * *" }
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-urgency-sweep:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('urgency-sweep', async () => {
    const sb = createServiceRoleClient();

    const { data: orgs, error } = await sb
      .from('organizations')
      .select('id')
      .is('deleted_at', null);
    if (error) return failInternal(error);

    let updated = 0;
    let thresholdProposals = 0;
    const errors: { orgId: string; error: string }[] = [];

    for (const org of orgs ?? []) {
      try {
        const result = await runUrgencySweep(sb, org.id);
        updated += result.updated;
        thresholdProposals += result.thresholdProposals;
      } catch (e) {
        errors.push({ orgId: org.id, error: e instanceof Error ? e.message : 'unknown' });
      }
    }

    return ok({ updated, thresholdProposals, errors });
  });
}

// Vercel Cron invokes scheduled paths with GET — without this alias the
// schedule entry in vercel.json would 405 and the sweep would never run.
export { POST as GET };
