import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { getEnv } from '@/lib/env';
import { OPPORTUNISTIC_LAST_SWEEP_KEY, runOpportunisticSweep } from '@/lib/buy-agent/opportunistic';
import { runPerOrgAiSweep } from '@/lib/buy-agent/per-org-sweep';
import { runVerdictSweep } from '@/lib/buy-agent/verdict-sweep';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { asUpstreamQuotaError, isUpstreamQuotaError } from '@/lib/api/upstream-quota';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * GET|POST /api/cron/opportunistic-buy
 *
 * Scheduled opportunistic price sweep (spec 04 §5). Enabled by default; setting
 * OPPORTUNISTIC_BUY_ENABLED=false makes it a no-op that researches nothing.
 * Each org sweep is bounded by the per-run cap + circuit breaker + min-interval
 * gates inside runOpportunisticSweep. Gated by CRON_SECRET like the other crons.
 * GET because Vercel Cron invokes with GET; POST kept for manual triggering.
 *
 * Researches at most 20 workspaces per run, least recently swept first, and
 * skips workspaces nobody uses (see runPerOrgAiSweep).
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-opportunistic-buy:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  try {
    return await withCronMonitor('opportunistic-buy', () =>
      runPerOrgAiSweep(createServiceRoleClient(), {
        // Hard short-circuit when the module is disabled — never even list orgs.
        enabled: getEnv().OPPORTUNISTIC_BUY_ENABLED === 'true',
        sweep: runOpportunisticSweep,
        lastSweptKey: OPPORTUNISTIC_LAST_SWEEP_KEY,
        // New recommendations change which items still need a buy — refresh verdicts.
        afterCreate: runVerdictSweep,
        subsystem: 'web:opportunistic',
        label: 'opportunistic',
      }),
    );
  } catch (err) {
    if (isUpstreamQuotaError(err)) {
      const quota = asUpstreamQuotaError(err);
      return fail(quota.message, 503, quota.code);
    }
    throw err;
  }
}

// Vercel Cron invokes scheduled paths with GET — without this alias the
// schedule entry in vercel.json would 405 and the sweep would never run.
export { POST as GET };
