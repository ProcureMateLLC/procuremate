import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { ok, fail, fromError, fromRpcError, failInternal, isRpcUserError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import { loadGuestArrivals } from '@/lib/room-qr/load';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

// Confirm one arrival. receivedQuantity is what actually landed — it may be less than
// was sent (a short delivery), and zero is legal (the box never came). The RPC clamps
// anything above the requested amount, so an over-count can't drain the hub.
const schema = z.object({
  requestId: z.string().uuid(),
  receivedQuantity: z.number().int().min(0).max(100_000),
});

/**
 * What's on its way to the scanned room (PM-347) — the in-transit requests the asker
 * confirms by rescanning. Grant-gated; the room is always the grant's room, never the
 * client's.
 */
export async function GET(req: NextRequest) {
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:receive-get:${grant.roomId}`);
  if (limited) return limited;
  try {
    const arrivals = await loadGuestArrivals(grant.orgId, grant.roomId);
    return ok({ arrivals });
  } catch (err) {
    return fromError(err);
  }
}

/**
 * Confirm an arrival (PM-347). This is the ONLY point counts move — not on approval,
 * not on send, only when the box is confirmed here. The asker has no account; their
 * fresh grant on THIS room is the authority, so org + room come from the grant and are
 * re-checked inside `receive_request` against the request's own org/room — a grant for
 * one room can never confirm another room's request.
 *
 * A partial delivery moves the real amount and leaves the shortfall visible; zero closes
 * the request and moves nothing. The transfer runs through the existing room→room mover,
 * the single writer — this route builds no second one. Confirming twice is impossible:
 * `receive_request` only advances an `in_transit` row, so a replay hits "not in transit".
 */
export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:receive:${grant.roomId}`);
  if (limited) return limited;
  try {
    const { requestId, receivedQuantity } = schema.parse(await req.json());
    const service = createServiceRoleClient();
    const { data, error } = await service.rpc('receive_request', {
      p_org: grant.orgId,
      p_room_id: grant.roomId,
      p_request: requestId,
      p_received_quantity: receivedQuantity,
      p_submitter: grant.name,
      p_received_by: undefined, // a guest has no user id; the RPC records the name only
    });
    if (error) {
      // A controlled invalid/forbidden/not-found is the asker's business (already
      // received, wrong room) → a friendly 4xx. A raw fault is ours → 500 + Sentry.
      if (isRpcUserError(error.message)) {
        return fromRpcError(error);
      }
      logger.error('room-qr: receive_request failed', {
        orgId: grant.orgId,
        roomId: grant.roomId,
        error: error.message,
      });
      return failInternal(new Error(error.message));
    }
    return ok(data ?? { status: 'received' });
  } catch (err) {
    return fromError(err);
  }
}
