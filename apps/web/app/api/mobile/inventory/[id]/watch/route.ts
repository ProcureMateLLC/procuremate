import type { NextRequest } from 'next/server';
import type { MobileWatchReceipt } from '@procuremate/shared-types';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, fromRpcError, isRpcUserError, ok } from '@/lib/api/respond';
import { hasCapability } from '@/lib/auth/capabilities';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { setWatchedStores, watchedStoresBodySchema } from '@/lib/pricing/watch-commands';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const NOT_ALLOWED = 'Only owners and managers can choose which stores to watch';

/**
 * Choose which stores the weekly sweep re-prices for this item's product
 * (PM-540), from the phone. The same write seam as the web item page's "Save
 * watched stores": `set_price_watches` sets the whole set, so the capture
 * queue's replay of a lost response is a no-op and needs no idempotency key.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    if (session.role === 'staff') return fail(NOT_ALLOWED, 403, 'capability');

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    // Watching commits recurring paid research — one AI price check per store
    // about once a week.
    const gated = await requireRestockAccess();
    if (gated) return gated;

    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404, 'not_found');

    const client = await createClient();
    if (!(await hasCapability(client, session.userId, 'vendor.manage'))) {
      return fail(NOT_ALLOWED, 403, 'capability');
    }
    // The whole watched set for this product — never a single toggle (retry-safe).
    const { vendorIds } = watchedStoresBodySchema.parse(await request.json());
    const receipt: MobileWatchReceipt = await setWatchedStores(client, { itemId: id, vendorIds });
    return ok(receipt);
  } catch (error) {
    // The RPC's controlled refusals (`forbidden:`, `not found:`, `invalid:`)
    // are answers, not faults; anything else must not leak its message.
    if (error instanceof Error && isRpcUserError(error.message)) return fromRpcError(error);
    return fromError(error);
  }
}
