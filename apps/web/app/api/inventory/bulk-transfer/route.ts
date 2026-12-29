// POST /api/inventory/bulk-transfer — relocate several items to one room in a
// single action (Location System v2 §3.1). PM-332: this is now ONE atomic call
// (bulk_move_to_room). Each item with stock is moved through apply_transfer (a
// real Transfer event that merges into the destination record); empty records are
// reassigned; items already in the destination are skipped. A failure anywhere —
// a bad quantity, or someone else moving that stock first — rolls the WHOLE order
// back, so the counts are never left half-moved.
import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { inventoryBulkTransferSchema } from '@/lib/validation/schemas';
import { bulkMoveToRoom } from '@/lib/inventory/writes';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = inventoryBulkTransferSchema.parse(await req.json());
    const supabase = await createClient();

    const result = await bulkMoveToRoom(supabase, body.to_location_id, body.item_ids);
    if (!result.ok) {
      // The batch rolled back — counts are exactly as they were. Ask for a retry
      // rather than reporting a partial move that didn't happen.
      return fail(
        'Couldn’t move the order — nothing changed, try again',
        409,
        'bulk_move_rolled_back',
      );
    }

    return ok({
      moved: result.moved ?? 0,
      skipped: result.skipped ?? 0,
      to_location_id: body.to_location_id,
    });
  } catch (e) {
    return fromError(e);
  }
}
