import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { loadMobileOrderingContext } from '@/lib/mobile/ordering-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * What the phone's checkout needs before anything is sent (PM-537): whether
 * ordering is set up, which buildings can take a delivery, and which stores are
 * connected — the same reads the web cart makes.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const gated = await requireRestockAccess();
    if (gated) return gated;

    const sb = await createClient();
    return ok(await loadMobileOrderingContext(sb, session.organizationId));
  } catch (error) {
    return fromError(error);
  }
}
