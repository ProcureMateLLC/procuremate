import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import { loadGuestMoveOptions } from '@/lib/room-qr/load';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
// The whole order is applied in one transactional RPC (room_qr_bulk_move_items),
// which loops the lines server-side. A large order is still one round-trip, but
// give the transaction room to finish before the platform times it out.
export const maxDuration = 60;

/**
 * A real order from the hub is ~15 lines. The cap is the only thing bounding the
 * loop's wall time and the write volume one guest grant can drive, so keep it
 * near reality rather than at a round number nobody chose.
 */
const MAX_LINES = 50;

// One destination, many lines: the hub ships a whole order to one facility, so
// the mover picks where it's going once and checks off what's in the order.
const schema = z.object({
  toRoomId: z.string().uuid(),
  lines: z
    .array(z.object({ fromItemId: z.string().uuid(), quantity: z.number().int().min(1) }))
    .min(1)
    .max(MAX_LINES),
});

/**
 * Options for the guest move screen (PM-274): stock in the scanned room + the
 * rooms it can move to. Grant-gated; the source room is always the grant's room.
 */
export async function GET(req: NextRequest) {
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:move-get:${grant.roomId}`);
  if (limited) return limited;
  try {
    const options = await loadGuestMoveOptions(grant.orgId, grant.roomId);
    return ok(options);
  } catch (err) {
    return fromError(err);
  }
}

/**
 * Move stock from the scanned room to another room in the same org (PM-274, batched
 * in PM-333). The source room is taken from the signed grant, never the client, so a
 * guest can only move out of their own room. The whole order goes through the
 * service-role room_qr_bulk_move_items RPC in ONE transaction (PM-332): it delegates
 * each line to room_qr_move_item — same org/room/on-hand validation and the same
 * transfer + ledger a logged-in move writes, stamping the guest's name into the notes
 * for the Timeline — and a failure anywhere rolls the WHOLE order back. So it either
 * fully lands or nothing does, and there is no partial-move state to report.
 */
export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:move:${grant.roomId}`);
  if (limited) return limited;
  try {
    const { toRoomId, lines } = schema.parse(await req.json());
    if (toRoomId === grant.roomId) {
      return fail('Pick a different room to move it to', 400, 'room_qr_same_room');
    }
    const service = createServiceRoleClient();

    const { data, error } = await service.rpc('room_qr_bulk_move_items', {
      p_org: grant.orgId,
      p_from_room_id: grant.roomId,
      p_to_room_id: toRoomId,
      p_lines: lines.map((l) => ({ from_item: l.fromItemId, qty: l.quantity })),
      p_submitter: grant.name,
    });

    const result = (data ?? null) as { ok?: boolean; moved?: number; error?: string } | null;
    if (error || !result?.ok) {
      // A rolled-back order leaves the counts untouched; the guest just retries.
      // The reason is the only record of WHY (bad destination, expired grant,
      // someone else moved that stock first), and the guest only sees a summary —
      // without this a count drifting at Harbor leaves nothing to grep.
      logger.error('room-qr: bulk move failed', {
        orgId: grant.orgId,
        fromRoomId: grant.roomId,
        toRoomId,
        lines: lines.length,
        error: error?.message ?? result?.error ?? 'unknown',
      });
      return fail(
        'Could not move that order — nothing changed, try again',
        400,
        'room_qr_move_failed',
      );
    }

    return ok({ moved: result.moved ?? lines.length, total: lines.length });
  } catch (err) {
    return fromError(err);
  }
}
