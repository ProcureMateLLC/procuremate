import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { restoreInventoryItem } from '@/lib/inventory/writes';
import { isUuid } from '@/lib/api/is-uuid';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

// Un-remove a soft-removed item (the undo toast's Undo). The RPC is the
// org/capability-gated inverse of soft_remove_inventory_item.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);
    try {
      const supabase = await createClient();
      await restoreInventoryItem(supabase, { itemId: id });
      // A restore writes no count, so the minute sweep cannot see it.
      scheduleLowStockRefresh(session.organizationId);
      return ok({ id });
    } catch (e) {
      // A stale undo (item already restored, or never removed) is a routine
      // client condition, not a server incident — keep it out of Sentry.
      if (e instanceof Error && e.message.includes('not found in org or not removed')) {
        return fail('Item is not removed', 409, 'not_removed');
      }
      return e instanceof Error ? fromRpcError(e) : fromError(e);
    }
  } catch (error) {
    return fromError(error);
  }
}
