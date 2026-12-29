import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { getCanonicalOrigin } from '@/lib/url/origin';
import { refreshLowStockForRecentChanges } from '@/lib/notifications/low-stock-alert';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * GET /api/cron/low-stock-sweep — every minute.
 *
 * Keeps the live low-stock alert ("Listerine is running low in Main building") within
 * about a minute of any count or target change, whichever of the many write paths made
 * it: every organization whose stock or item records changed in the last few minutes
 * is refreshed through `refreshLowStockNotice`, the alert's only writer. Gated by
 * CRON_SECRET. Scheduled in vercel.json.
 */
export async function GET(req: NextRequest) {
  const limited = await checkRateLimit(rateLimiters.webhook, `low-stock-sweep:${getClientIp(req)}`);
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('low-stock-sweep', async () => {
    const result = await refreshLowStockForRecentChanges(createServiceRoleClient(), {
      now: new Date(),
      appUrl: getCanonicalOrigin(req),
    });
    return ok(result);
  });
}
