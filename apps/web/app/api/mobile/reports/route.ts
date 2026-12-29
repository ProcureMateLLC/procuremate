import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { loadMobileReports } from '@/lib/mobile/reports-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { loadBillingPlan } from '@/lib/billing/plans-load';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const sb = await createClient();
    const billing = await loadBillingPlan(sb, session.organizationId);
    const reports = await loadMobileReports(sb, session.organizationId);
    if (billing.plan !== 'pro') {
      return ok({
        ...reports,
        summary:
          'Inventory usage is included. Upgrade to Pro for spend, supplier and savings reports.',
        cards: reports.cards.filter((card) => card.key === 'usage'),
      });
    }
    return ok(reports);
  } catch (error) {
    return fromError(error);
  }
}
