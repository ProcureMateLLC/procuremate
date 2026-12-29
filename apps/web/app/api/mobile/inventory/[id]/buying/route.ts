import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { loadMobileItemBuying } from '@/lib/mobile/item-buying-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * The buying half of the phone's item detail (PM-539, PM-540): price summary,
 * buy-timing advice, reorder-by date and the product's stores. A new route
 * rather than fields on the item detail, which installed builds parse strictly.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const gated = await requireRestockAccess();
    if (gated) return gated;

    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404, 'not_found');

    const sb = await createClient();
    const buying = await loadMobileItemBuying(
      sb,
      { organizationId: session.organizationId, userId: session.userId, role: session.role },
      id,
      new Date(),
    );
    if (!buying) return fail('Inventory item not found', 404, 'not_found');
    return ok(buying);
  } catch (error) {
    return fromError(error);
  }
}
