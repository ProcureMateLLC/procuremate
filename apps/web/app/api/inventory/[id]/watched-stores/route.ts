import { type NextRequest } from 'next/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, fromRpcError, isRpcUserError, ok } from '@/lib/api/respond';
import { hasCapability } from '@/lib/auth/capabilities';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { setWatchedStores, watchedStoresBodySchema } from '@/lib/pricing/watch-commands';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Choose which stores the weekly sweep re-prices for this item's product
 * (PM-540). Owners and managers only; the item page's "Save watched stores".
 */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const crossOrigin = assertSameOrigin(req);
    if (crossOrigin) return crossOrigin;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const { id } = await params;
    if (!isUuid(id)) return fail('Item not found', 404);

    const supabase = await createClient();
    if (!(await hasCapability(supabase, session.userId, 'vendor.manage'))) {
      return fail('Only owners and managers can choose which stores to watch', 403, 'capability');
    }
    // Watching commits recurring paid research — one AI price check per store
    // about once a week — the same reason find-prices is gated.
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    // The whole watched set for this product — never a single toggle (retry-safe).
    const { vendorIds } = watchedStoresBodySchema.parse(await req.json());
    return ok(await setWatchedStores(supabase, { itemId: id, vendorIds }));
  } catch (err) {
    // The RPC's controlled refusals (`forbidden:`, `not found:`, `invalid:`)
    // are answers, not faults; anything else must not leak its message.
    if (err instanceof Error && isRpcUserError(err.message)) return fromRpcError(err);
    return fromError(err);
  }
}
