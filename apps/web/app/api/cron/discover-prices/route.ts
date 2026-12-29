import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { getEnv } from '@/lib/env';
import { DISCOVERY_LAST_SWEEP_KEY, runDiscoverySweep } from '@/lib/buy-agent/discovery';
import { runPerOrgAiSweep } from '@/lib/buy-agent/per-org-sweep';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { asUpstreamQuotaError, isUpstreamQuotaError } from '@/lib/api/upstream-quota';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * GET|POST /api/cron/discover-prices
 *
 * Scheduled price-DISCOVERY sweep (PM-248). The opportunistic cron only refreshes
 * already-priced, well-stocked items; this one discovers prices for never-priced
 * items so below-par stock stops showing "no price yet" without a manual trigger.
 * Each org sweep is bounded by the per-org interval gate + coverage cap inside
 * runDiscoverySweep, and skips loudly when research env (Tavily/Anthropic) is unset.
 * Gated by CRON_SECRET like the other crons. GET because Vercel Cron invokes with
 * GET; POST kept for manual triggering.
 *
 * Researches at most 20 workspaces per run, least recently discovered first, and
 * skips workspaces nobody uses (see runPerOrgAiSweep).
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-discover-prices:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  try {
    return await withCronMonitor('discover-prices', () =>
      runPerOrgAiSweep(createServiceRoleClient(), {
        // Hard short-circuit when the module is disabled — never even list orgs.
        enabled: getEnv().PRICE_DISCOVERY_ENABLED === 'true',
        sweep: runDiscoverySweep,
        lastSweptKey: DISCOVERY_LAST_SWEEP_KEY,
        subsystem: 'web:discovery',
        label: 'discover-prices',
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
