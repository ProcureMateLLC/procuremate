import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { ok, fail, fromError, fromRpcError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import { loadGuestRoomStock } from '@/lib/room-qr/load';

export const dynamic = 'force-dynamic';

const schema = z.object({
  itemId: z.string().uuid(),
  quantity: z.number().int().min(1),
});

/** Result of the service-role `room_qr_consume` RPC. */
interface ConsumeResult {
  outcome: 'ok' | 'not_takeable';
  deducted?: number;
  remaining?: number;
  capped?: boolean;
}

/**
 * Stock the guest can take out of the scanned room (PM-341). Grant-gated; the room
 * is always the grant's room, never the client's.
 */
export async function GET(req: NextRequest) {
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:consume-get:${grant.roomId}`);
  if (limited) return limited;
  try {
    const items = await loadGuestRoomStock(grant.orgId, grant.roomId);
    return ok({ items });
  } catch (err) {
    return fromError(err);
  }
}

/**
 * Deduct stock a guest took out of the scanned room (PM-341, made race-safe in PM-360).
 * The room + submitter come from the signed grant, never the client, so a guest can only
 * draw down their own room.
 *
 * The whole decrement is one atomic step in the service-role `room_qr_consume` RPC: it
 * locks the item row, floors the deduction at zero, writes the same ledger row a
 * logged-in count would (stamped with the guest's name for the Timeline), and returns
 * how many it ACTUALLY took. That closes the old read-then-write race — two concurrent
 * takes can no longer both read the same on-hand and drive the count negative — and lets
 * us tell the guest the truth when the shelf ran out mid-take, instead of a stale
 * pre-flight number.
 */
export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:consume:${grant.roomId}`);
  if (limited) return limited;
  try {
    const { itemId, quantity } = schema.parse(await req.json());

    const service = createServiceRoleClient();
    const { data, error } = await service.rpc('room_qr_consume', {
      p_org: grant.orgId,
      p_room_id: grant.roomId,
      p_item: itemId,
      p_qty: quantity,
      p_submitter: grant.name,
    });
    // Classify the RPC's outcome by its message prefix: controlled `invalid:` /
    // `forbidden:` cases return a friendly 4xx, only genuine faults 500 + page
    // Sentry (PM-364). The raw DB message never reaches the client. The other
    // guest-facing cases (not-takeable, none-left) come from the RPC's outcome
    // below, not raised.
    if (error) return fromRpcError(error);

    const result = data as ConsumeResult | null;
    if (!result || result.outcome === 'not_takeable') {
      return fail('Scan the room code again to continue', 404, 'room_qr_item_not_found');
    }
    const deducted = result.deducted ?? 0;
    if (deducted <= 0)
      return fail('There is none of that left to take', 400, 'room_qr_none_on_hand');
    return ok({ deducted, capped: result.capped ?? false });
  } catch (err) {
    return fromError(err);
  }
}
