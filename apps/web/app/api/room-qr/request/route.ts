import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { ok, fail, fromError, fromRpcError, failInternal, isRpcUserError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import { loadGuestRequestables, loadGuestRecipients } from '@/lib/room-qr/load';
import { notifyRequestsAsked } from '@/lib/notifications/write';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

// One basket line. A catalog item carries its canonical_item_id (a real uuid);
// a freeform / non-catalog ask (PM-366) has no id, only the typed name. Dedupe is
// the client's job (its basket is keyed by product); the RPC is a plain insert with
// no unique key, so a repeated line would create a duplicate request row.
const lineSchema = z.object({
  productKey: z.string().uuid().nullable().optional(),
  productName: z.string().trim().min(1).max(200),
  quantity: z.number().int().min(1).max(100_000),
});
// The basket (PM-365): one ask can carry several products, so the "+" builds a list
// instead of replacing the last pick. A single-line basket is the common case.
//
// Recipient (PM-363): who the ask is addressed to — a named person OR a building,
// never both, and both optional (an unaddressed ask still lands, routed to the hub).
// The guest picks an id, but the RPC re-checks every id against the grant's org, so a
// guest can never address outside the room's org.
const schema = z.object({
  items: z.array(lineSchema).min(1).max(50),
  recipientUserId: z.string().uuid().nullable().optional(),
  recipientLocationId: z.string().uuid().nullable().optional(),
});

/**
 * What the scanned room can ask the hub for (PM-341) — its usuals plus the org's
 * catalog for search. Grant-gated; the room is always the grant's room, never the
 * client's.
 */
export async function GET(req: NextRequest) {
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:request-get:${grant.roomId}`);
  if (limited) return limited;
  try {
    // Requestables and recipients in one round-trip — the ask screen needs both to
    // draw the item list and the grouped "who does this go to" picker (PM-363).
    const [items, recipients] = await Promise.all([
      loadGuestRequestables(grant.orgId, grant.roomId),
      loadGuestRecipients(grant.orgId, grant.roomId),
    ]);
    return ok({ items, recipients });
  } catch (err) {
    return fromError(err);
  }
}

/**
 * Record a guest's ask for stock (PM-341 / PM-365 / PM-366). The requesting room and
 * submitter come from the signed grant, never the client, so a guest can only ask on
 * behalf of their own room — the same seam as the guest add/move/consume paths.
 *
 * A basket (PM-365): one submission can carry several products, each a separate
 * `stock_requests` row via the service-role `room_qr_request_stock` RPC (status
 * 'requested'); from there they surface in the hub run for a human to approve or deny.
 * A line may be a catalog product (with its canonical id) OR a freeform, non-catalog
 * ask (name only, no id — PM-366); the RPC stores each, and never dead-ends on a new
 * item the org doesn't track yet.
 *
 * Lenient like the in-app basket: a line that fails is recorded, not fatal, and the
 * response says how many landed. Only an all-failed basket is surfaced as an error —
 * classified (validation vs fault) from the first failure so a real outage still pages.
 */
export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:request:${grant.roomId}`);
  if (limited) return limited;
  try {
    const { items, recipientUserId, recipientLocationId } = schema.parse(await req.json());
    const service = createServiceRoleClient();
    let requested = 0;
    let faults = 0; // per-line failures that are genuine faults, not business "no"s
    let firstError: { message: string } | null = null;
    const createdIds: string[] = []; // for the ask notifications, after the basket lands
    for (const line of items) {
      const { data, error } = await service.rpc('room_qr_request_stock', {
        p_org: grant.orgId,
        p_room_id: grant.roomId,
        // A freeform ask sends a null canonical id. The RPC's uuid arg accepts null at
        // runtime (PostgREST passes it through); the generated Args type models it as
        // non-null, so the assertion only satisfies that type — it does not make the
        // runtime value non-null.
        p_canonical_item_id: (line.productKey ?? null)!,
        p_display_name: line.productName,
        p_qty: line.quantity,
        p_submitter: grant.name,
        // Recipient (PM-363): validated against the grant's org inside the RPC.
        p_recipient_user: recipientUserId ?? undefined,
        p_recipient_location: recipientLocationId ?? undefined,
      });
      if (error) {
        firstError ??= error;
        // A controlled `invalid:`/`forbidden:` rejection is the guest's ask, not an
        // outage; a raw fault is ours. Log + count only the latter so a fault never
        // hides silently behind a partial success (and can escalate below).
        if (isRpcUserError(error.message)) {
          logger.warn('room-qr: request line rejected', { code: 'rpc_user_error' });
        } else {
          logger.error('room-qr: request line failed', {
            orgId: grant.orgId,
            roomId: grant.roomId,
            error: error.message,
          });
          faults += 1;
        }
      } else {
        requested += 1;
        if (typeof data === 'string') createdIds.push(data);
      }
    }
    // Tell the addressee(s) something's waiting (PM-350). Best-effort — the ask is
    // already recorded; a failed ping never fails the request.
    await notifyRequestsAsked(service, createdIds);
    if (requested === 0) {
      // Nothing landed. If any line failed on a real fault, that's an outage — 500 +
      // Sentry — not a business 4xx, even if an earlier line was a plain `invalid:`.
      // A cleanly all-rejected basket surfaces the first reason as a friendly 4xx
      // (PM-364); the raw DB message never reaches the client either way.
      if (faults > 0) return failInternal(new Error('every room-qr request line failed'));
      if (firstError) return fromRpcError(firstError);
    }
    return ok({ requested, failed: items.length - requested });
  } catch (err) {
    return fromError(err);
  }
}
