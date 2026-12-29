import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { hasCapability } from '@/lib/auth/capabilities';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { restoreInventoryItem } from '@/lib/inventory/writes';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Un-remove a soft-removed item — the handheld's "Restore" after a remove.
 * `restore_inventory_item` is conditional on `removed_at is not null`, so a
 * replay raises; that is a routine 409, not an incident. No ledger claim.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.item_edit) {
      return fail('Editing items is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404, 'not_found');

    try {
      const sb = await createClient();
      if (!(await hasCapability(sb, session.userId, 'inventory.soft_remove'))) {
        return fail('You cannot restore items', 403, 'forbidden');
      }
      await restoreInventoryItem(sb, { itemId: id });
      // A restore writes no count, so the minute sweep cannot see it.
      scheduleLowStockRefresh(session.organizationId);
      return ok({ id });
    } catch (error) {
      // `restore_inventory_item` raises this exact `forbidden:` message when the
      // row is not removed, which `fromRpcError` would read as a 403. A replayed
      // restore is a conflict, not a permission problem, so match the RPC's full
      // message and map it to 409 before falling through.
      if (
        error instanceof Error &&
        error.message.includes('forbidden: item not found in org or not removed')
      ) {
        return fail('This item is not removed', 409, 'not_removed');
      }
      return error instanceof Error ? fromRpcError(error) : fromError(error);
    }
  } catch (error) {
    return fromError(error);
  }
}
