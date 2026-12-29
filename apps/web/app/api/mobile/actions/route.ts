import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { loadMobileActions } from '@/lib/mobile/actions-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    // The same preview gate as the web /buy page and the mobile write commands.
    // Ungated, this read handed any authenticated non-previewer the board web
    // deliberately withholds — vendor names, unit prices, landed costs — with
    // action buttons whose every press dead-ends in the writes' 403. The client
    // renders `restock_unavailable` as coming-soon, not as an error.
    const gated = await requireRestockAccess();
    if (gated) return gated;

    const sb = await createClient();
    return ok(await loadMobileActions(sb, session.organizationId, session.userId, session.role));
  } catch (error) {
    return fromError(error);
  }
}
