import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok, failInternal } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { runParTuning } from '@/lib/par/tuning-sweep';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * POST /api/cron/par-tuning-proposals
 *
 * Par self-tuning (Location System v2 §4.3). For every non-deleted org, observe
 * recent burn on items that already have a par and PROPOSE a converged par when it
 * meaningfully diverges (via proposeTunedPar). Writes reorder_threshold_proposals
 * the operator accepts/rejects — never a silent rewrite. Gated by CRON_SECRET like
 * the other cron routes. Registered daily in vercel.json.
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(rateLimiters.webhook, `cron-par-tuning:${getClientIp(req)}`);
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('par-tuning-proposals', async () => {
    const sb = createServiceRoleClient();
    const { data: orgs, error } = await sb
      .from('organizations')
      .select('id')
      .is('deleted_at', null);
    if (error) return failInternal(error);

    const now = Date.now();
    let proposals = 0;
    let failed = 0;
    const errors: { orgId: string; error: string }[] = [];

    for (const org of orgs ?? []) {
      try {
        const result = await runParTuning(sb, org.id, now);
        proposals += result.proposals;
        failed += result.failed;
      } catch (e) {
        errors.push({ orgId: org.id, error: e instanceof Error ? e.message : 'unknown' });
      }
    }

    return ok({ proposals, failed, errors });
  });
}

// Vercel Cron invokes scheduled paths with GET — without this alias the
// schedule entry in vercel.json would 405 and the sweep would never run.
export { POST as GET };
