import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok, failInternal } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { availableSavings } from '@/lib/recommendations/available';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * POST /api/cron/savings-snapshot
 *
 * Weekly snapshot of each org's total available savings into savings_snapshots,
 * so Mate's savings-trend can show the opportunity over time. No AI calls. Gated
 * by CRON_SECRET (same pattern as other cron routes). Idempotent per org/day
 * (upsert on the unique (organization_id, captured_on)).
 *
 * Scheduled in vercel.json: { "path": "/api/cron/savings-snapshot", "schedule": "30 3 * * 1" }
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-savings-snapshot:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('savings-snapshot', async () => {
    const sb = createServiceRoleClient();

    const { data: orgs, error } = await sb
      .from('organizations')
      .select('id')
      .is('deleted_at', null);
    if (error) return failInternal(error);

    const capturedOn = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
    let snapshotted = 0;
    const errors: { orgId: string; error: string }[] = [];

    for (const org of orgs ?? []) {
      try {
        const { totalAnnualSavings, recCount } = await availableSavings(sb, org.id);
        const { error: upErr } = await sb.from('savings_snapshots').upsert(
          {
            organization_id: org.id,
            captured_on: capturedOn,
            total_available_savings: totalAnnualSavings,
            rec_count: recCount,
          },
          { onConflict: 'organization_id,captured_on' },
        );
        if (upErr) throw new Error(upErr.message);
        snapshotted++;
      } catch (e) {
        errors.push({ orgId: org.id, error: e instanceof Error ? e.message : 'unknown' });
      }
    }

    return ok({ snapshotted, errors });
  });
}

// Vercel Cron invokes scheduled paths with GET — without this alias the
// schedule entry in vercel.json would 405 and the snapshot would never run.
export { POST as GET };
