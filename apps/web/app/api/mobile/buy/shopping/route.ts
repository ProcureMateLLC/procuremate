import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { loadMobileShopping } from '@/lib/mobile/shopping-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * The phone's Buy landing: "Buy again" and "Deals" (PM-541), built by the web
 * Buy page's own builders. Restock-gated like the rest of the board.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    // Past prices and store names are the withheld half of Restock; the phone
    // renders `restock_unavailable` as coming soon.
    const gated = await requireRestockAccess();
    if (gated) return gated;

    const sb = await createClient();
    return ok(await loadMobileShopping(sb, session.organizationId, new Date()));
  } catch (error) {
    return fromError(error);
  }
}
