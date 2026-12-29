import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { loadMobileItemOffers } from '@/lib/mobile/item-buying-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
// A live store check waits at most 15 s for Zinc (lib/buy/compare-stores-load).
export const maxDuration = 30;

/**
 * Compare stores on the phone (PM-538): the web modal's comparison, from the
 * same loader. Owners and managers may get Zinc's live price, which spends AI
 * credit; everyone else, and every failure on that path, gets the stored quotes.
 *
 * No same-origin check like the web route's: the required mobile version
 * header is a custom header no other site can make a browser send.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    // Per-vendor pricing is the withheld half of Restock.
    const gated = await requireRestockAccess();
    if (gated) return gated;

    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404, 'not_found');

    const sb = await createClient();
    const comparison = await loadMobileItemOffers(
      sb,
      { organizationId: session.organizationId, userId: session.userId, role: session.role },
      id,
      new Date(),
    );
    if (!comparison) return fail('Inventory item not found', 404, 'not_found');
    return ok(comparison);
  } catch (error) {
    return fromError(error);
  }
}
