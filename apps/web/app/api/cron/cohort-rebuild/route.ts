import type { NextRequest } from 'next/server';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { fail, ok } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { rebuildCohort } from '@/lib/buy/cohort-build';
import { createCohortSource } from '@/lib/buy/cohort-source';

export const dynamic = 'force-dynamic';
/** Existing scheduler authentication, no new schedule or behavioral serving.
 * Only the last completed fixed quarter is built; callers cannot probe segments. */
export async function POST(request: NextRequest) {
  const unauthorized = requireCronSecret(request);
  if (unauthorized) return unauthorized;
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cohort-rebuild:${getClientIp(request)}`,
  );
  if (limited) return limited;
  try {
    const now = new Date();
    const q = Math.floor(now.getUTCMonth() / 3);
    const quarter = `${now.getUTCFullYear() - (q === 0 ? 1 : 0)}-Q${q === 0 ? 4 : q}`;
    const sb = createServiceRoleClient();
    const result = await rebuildCohort(sb, createCohortSource(sb), quarter, () => new Date());
    return ok({
      state: result.releaseIds.length ? 'built_not_activated' : 'insufficient_evidence',
    });
  } catch {
    return fail(
      'Cohort rebuild did not publish. Authorization may have changed.',
      503,
      'unavailable',
    );
  }
}
