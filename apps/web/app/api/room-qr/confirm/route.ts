import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { ok, fail, fromError, fromRpcError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { resolveOrCreateCanonical } from '@/lib/inventory/resolve-canonical';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import { logger } from '@/lib/logger';

const schema = z.object({
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        quantity: z.number().int().min(1),
        unit: z.string().trim().optional(),
        category: z.string().trim().optional(),
      }),
    )
    .min(1)
    .max(50),
});

export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');
  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:confirm:${grant.roomId}`);
  if (limited) return limited;
  try {
    const { items } = schema.parse(await req.json());
    const service = createServiceRoleClient();
    let inserted = 0;
    for (const it of items) {
      const canon = await resolveOrCreateCanonical(service, service, {
        vertical: grant.vertical,
        displayName: it.name,
        category: it.category ?? null,
        unit: it.unit ?? null,
        orgId: grant.orgId,
      });
      const { error } = await service.rpc('room_qr_add_item', {
        p_org: grant.orgId,
        p_room_id: grant.roomId,
        p_canonical_item_id: canon.id,
        p_display_name: canon.displayName,
        p_qty: it.quantity,
        p_submitter: grant.name,
      });
      if (error) {
        // Never return the raw DB message (it can carry a constraint name or other
        // internal detail) — the consume/request routes take the same care.
        if (inserted > 0) {
          // Some items already landed (this loop isn't transactional), so keep the
          // count but drop the raw reason; the guest re-adds whatever didn't save.
          logger.error('room-qr: add item partial write failed', {
            error: error.message,
            orgId: grant.orgId,
            roomId: grant.roomId,
            inserted,
          });
          return fail(
            `Saved ${inserted} of ${items.length} item(s); the rest didn't save — please add them again.`,
            207,
            'room_qr_partial_write',
          );
        }
        return fromRpcError(error);
      }
      inserted += 1;
    }
    return ok({ inserted });
  } catch (err) {
    return fromError(err);
  }
}
