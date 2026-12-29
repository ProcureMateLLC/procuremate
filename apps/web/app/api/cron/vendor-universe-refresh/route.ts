import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok, failInternal } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { runVendorDiscoveryAndSeed } from '@/lib/vendor-universe/seed';
import { hasAiCredit } from '@/lib/ai-credit/gate';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import type { Vertical } from '@procuremate/shared-types';

// LLM vendor discovery across many orgs can run long; set the ceiling explicitly.
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const SIX_MONTHS_MS = 6 * 30 * 24 * 60 * 60 * 1000;

/**
 * POST /api/cron/vendor-universe-refresh
 *
 * 6-month refresh cycle. Finds orgs whose vendor_universe_config has not been
 * refreshed in the past 6 months (or has never been discovered), re-runs the
 * research agent with the stored profile, upserts the results, and updates
 * last_discovered_at.
 *
 * Gated by CRON_SECRET (same pattern as the notifications cron). Schedule
 * registered in vercel.json: "0 3 1 *\/6 *" (1st of every 6th month at 03:00 UTC).
 *
 * Processes at most 20 orgs per run to stay within Vercel function timeout.
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-vendor-universe:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('vendor-universe-refresh', async () => {
    const supabase = createServiceRoleClient();
    const cutoff = new Date(Date.now() - SIX_MONTHS_MS).toISOString();

    const { data: configs, error } = await supabase
      .from('vendor_universe_config')
      .select(
        'organization_id, locations, what_they_buy, org_type, tax_status, organizations!inner(deleted_at)',
      )
      .is('organizations.deleted_at', null)
      .or(`last_discovered_at.is.null,last_discovered_at.lt.${cutoff}`)
      .limit(20);

    if (error) return failInternal(error);
    if (!configs || configs.length === 0) return ok({ refreshed: 0, skipped: 0, noCredit: 0 });

    const orgIds = configs.map((c) => c.organization_id);
    const { data: orgs } = await supabase
      .from('organizations')
      .select('id, vertical')
      .in('id', orgIds);

    const verticalMap = new Map<string, string>((orgs ?? []).map((o) => [o.id, o.vertical]));

    let refreshed = 0;
    let skipped = 0;
    let noCredit = 0;

    for (const cfg of configs) {
      const vertical = verticalMap.get(cfg.organization_id);
      if (!vertical || !cfg.locations?.length || !cfg.what_they_buy?.length) {
        skipped++;
        continue;
      }

      // Background research is the largest AI spender. Skip orgs with no credit
      // rather than let a cron quietly blow past the ceiling — matches the
      // discover-prices / opportunistic-buy crons.
      if (!(await hasAiCredit(cfg.organization_id, supabase))) {
        noCredit++;
        continue;
      }

      try {
        await runVendorDiscoveryAndSeed(
          supabase,
          {
            organization_id: cfg.organization_id,
            locations: cfg.locations,
            what_they_buy: cfg.what_they_buy,
            org_type: cfg.org_type,
            tax_status: cfg.tax_status,
          },
          vertical as Vertical,
        );

        const now = new Date().toISOString();
        await supabase
          .from('vendor_universe_config')
          .update({ last_discovered_at: now, updated_at: now })
          .eq('organization_id', cfg.organization_id);

        await supabase
          .from('vendors')
          .update({ last_refreshed_at: now })
          .eq('organization_id', cfg.organization_id);

        refreshed++;
      } catch {
        skipped++;
      }
    }

    return ok({ refreshed, skipped, noCredit });
  });
}

// Vercel Cron invokes scheduled paths with GET — without this alias the
// schedule entry in vercel.json would 405 and the refresh would never run.
export { POST as GET };
