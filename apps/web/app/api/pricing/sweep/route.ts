import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, ok, failInternal } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { refreshWatchedPrices, sweepStalePrices } from '@/lib/pricing/runner';
import { missingResearchEnv } from '@/lib/buy-agent/research-config';
import { planResearchSweep, type ResearchSweepPlan } from '@/lib/buy-agent/research-sweep-orgs';
import {
  loadNewestQuoteAt,
  loadResearchSweepFacts,
} from '@/lib/buy-agent/research-sweep-orgs-load';
import { getEnv } from '@/lib/env';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * How long after the run starts a new check may still begin: 300 s minus one
 * research call's worst case (a 45 s timeout plus one retry), so the last check
 * started still finishes and records its attempt before the function is killed.
 */
const START_BUDGET_MS = 180_000;

/**
 * Watched stores go first and get at most this long — a hard stop, not a start
 * deadline: a check still running then is cut off and not recorded. So they can
 * never starve the in-universe sweep, which keeps the rest of the start budget.
 * Pairs cut off or not reached stay due and go first next week.
 */
const WATCHED_BUDGET_MS = 120_000;

export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-pricing-sweep:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;
  return withCronMonitor('pricing-sweep', async () => {
    const missingEnv = missingResearchEnv();
    if (missingEnv) {
      return fail(`Price research is not configured (missing ${missingEnv})`, 503);
    }

    const sb = createServiceRoleClient();
    const startedAt = Date.now();
    const deadline = startedAt + START_BUDGET_MS;

    // Stores a person chose to watch go first: they are a promise made on the
    // item page ("checked about once a week"), the in-universe sweep below is not.
    const watched = await refreshWatchedPrices(sb, {
      signal: AbortSignal.timeout(WATCHED_BUDGET_MS),
    });
    if (watched.capped) {
      // Not a fault — the pairs stay due and go first next week — but a run
      // that keeps capping means the budget (PM-521) needs raising.
      logger.warn('pricing sweep: watched stores left for next week', { ...watched });
    }

    const { data: vendorRows, error } = await sb
      .from('vendors')
      .select('organization_id')
      .eq('in_universe', true);
    if (error) return failInternal(error);

    const vendorOrgIds = new Set((vendorRows ?? []).map((r) => r.organization_id));
    if (vendorOrgIds.size === 0) {
      return ok({ watched, totalResearched: 0, totalWritten: 0, orgs: [] });
    }

    // The same rule as the daily research crons: only workspaces someone uses.
    // Rotate across runs by how stale each workspace's prices are (never-priced
    // first, then the oldest newest-current quote), so each run advances to the
    // most overdue workspaces instead of sweeping the same first few forever.
    let plan: ResearchSweepPlan;
    try {
      const [facts, newestQuoteAt] = await Promise.all([
        loadResearchSweepFacts(sb),
        loadNewestQuoteAt(sb),
      ]);
      plan = planResearchSweep(
        facts
          .filter((org) => vendorOrgIds.has(org.id))
          .map((org) => ({ ...org, lastSweptAt: newestQuoteAt.get(org.id) ?? null })),
        { billingEnforced: getEnv().BILLING_ENFORCEMENT_ENABLED === 'true' },
      );
    } catch (err) {
      return failInternal(err);
    }

    const MAX_ORGS_PER_RUN = 3;
    const orgIdsToProcess = plan.queue.slice(0, MAX_ORGS_PER_RUN);

    let totalResearched = 0;
    let totalWritten = 0;
    const orgs: { orgId: string; researched: number; written: number; capped: boolean }[] = [];

    for (const orgId of orgIdsToProcess) {
      if (Date.now() >= deadline) break;
      const result = await sweepStalePrices(sb, orgId, { deadline });
      totalResearched += result.researched;
      totalWritten += result.written;
      orgs.push({
        orgId,
        researched: result.researched,
        written: result.written,
        capped: result.capped,
      });
    }

    return ok({ watched, totalResearched, totalWritten, orgs, skipped: plan.skipped });
  });
}

// Vercel Cron invokes scheduled paths with GET — without this alias the
// schedule entry in vercel.json would 405 and the sweep would never run.
export { POST as GET };
