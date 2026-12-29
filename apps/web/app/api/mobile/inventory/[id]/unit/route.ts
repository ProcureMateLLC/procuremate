import type { NextRequest } from 'next/server';
import { z } from 'zod';
import type { MobileItemUnitReceipt } from '@procuremate/shared-types';
import { isUuid } from '@/lib/api/is-uuid';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { updateInventoryMetadata } from '@/lib/inventory/writes';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/** The web item edit's own bound on a unit (`PATCH /api/inventory/[id]`). */
const unitSchema = z.object({ unit: z.string().trim().min(1).max(50) }).strict();

/**
 * Set the unit an item's count is in, from the phone: the camera card's "Yes,
 * count in bottles" for an item counted one at a time. The same write the web
 * card's switch makes (`PATCH /api/inventory/[id]` with `unit` →
 * `update_inventory_metadata`), which changes no count and checks the
 * `inventory.adjust` capability itself.
 *
 * An absolute assignment, so a replayed request sets the same unit again and
 * needs no request key. Gated on `item_edit`, the phone's item-edit release
 * valve, and guarded by billing like every write.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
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

    const body = await readBoundedJson(request, 1024);
    try {
      const { unit } = unitSchema.parse(body);
      const client = await createClient();
      await updateInventoryMetadata(client, { itemId: id, unit });
      const receipt: MobileItemUnitReceipt = { id, unit };
      return ok(receipt);
    } catch (error) {
      return error instanceof z.ZodError || error instanceof SyntaxError
        ? fromError(error)
        : error instanceof Error
          ? fromRpcError(error)
          : fromError(error);
    }
  } catch (error) {
    return fromError(error);
  }
}
