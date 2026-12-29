// POST /api/inventory/[id]/transfer — move a quantity of an item to another room
// (within the same building OR across buildings in the org; the same-building
// constraint was relaxed in migration 0100 to power "move before you buy"). This is
// a single Transfer event: the apply_transfer RPC (Location System v2 §1.2)
// atomically writes one `transfers` row, find-or-creates the destination room's
// record, applies the two linked inventory_changes, and stamps them with the
// transfer_id — so a move is one queryable record with a from/to, not two orphan
// rows. All validation (org scope, enough on hand, movable product) lives in the RPC.
//
// DnD handoff — Three open questions, resolved here:
//  1. "Should the client create a new room record mid-drag?" No. The client move
//     is display-only optimism (reverted on failure); the destination record is
//     find-or-created SERVER-side by apply_transfer. The board never persists a
//     record it invented.
//  2. "One endpoint or two?" One. This single endpoint → one apply_transfer call →
//     one Transfer event (decrement + increment linked under a transfer_id), not
//     two separate PATCHes.
//  3. "Does a transfer trigger a Buy re-evaluation?" Yes, automatically. The Buy
//     restock board (rebalance-before-buy) and every other read surface are
//     force-dynamic and recompute from live per-room on-hand on each visit, so a
//     completed transfer re-evaluates them with no cache to bust. A same-building
//     transfer conserves the building total (resolves a REBALANCE nudge or re-splits
//     a BUY's per-room shortfall); a CROSS-building move shrinks the destination
//     building's shortfall, so it can also reduce that building's buy quantity.
//     Contract locked in lib/buy/__tests__/reorder-board.test.ts.
import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  executeInventoryTransfer,
  inventoryTransferBodySchema,
  TransferCommandError,
} from '@/lib/inventory/transfer-command';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);

    let body: ReturnType<typeof inventoryTransferBodySchema.parse>;
    try {
      body = inventoryTransferBodySchema.parse(await req.json());
    } catch (error) {
      return fromError(error);
    }

    try {
      const supabase = await createClient();

      return ok(
        await executeInventoryTransfer(supabase, {
          fromItemId: id,
          quantity: body.quantity,
          toRoomId: body.to_location_id,
        }),
      );
    } catch (error) {
      return error instanceof TransferCommandError ? fromRpcError(error) : fromError(error);
    }
  } catch (error) {
    return fromError(error);
  }
}
