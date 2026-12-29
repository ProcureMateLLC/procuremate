import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { loadMobileRecountPlan } from '@/lib/mobile/recount-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * The handheld's recount plan: which rooms to count next, in order. A read
 * for every role (counting is staff work), so no billing guard — the same
 * guard order as every other mobile read: session → version → rate limit.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const sb = await createClient();
    return ok(await loadMobileRecountPlan(sb, session.organizationId, new Date().toISOString()));
  } catch (error) {
    return fromError(error);
  }
}
