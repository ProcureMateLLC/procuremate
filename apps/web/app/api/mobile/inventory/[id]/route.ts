import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { hasCapability } from '@/lib/auth/capabilities';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { softRemoveInventoryItem, updateInventoryMetadata } from '@/lib/inventory/writes';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { loadMobileItemDetail } from '@/lib/mobile/item-detail-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const stockLimitSchema = z
  .object({
    reorder_point: z.number().int().nonnegative().max(2_147_483_647).nullable(),
  })
  .strict();

/** Absolute metadata assignment: retries set the same limit, never add stock. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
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
      const body = stockLimitSchema.parse(await request.json());
      const client = await createClient();
      if (
        session.role === 'staff' ||
        !(await hasCapability(client, session.userId, 'inventory.adjust'))
      ) {
        return fail('You cannot set stock limits', 403, 'forbidden');
      }
      await updateInventoryMetadata(client, {
        itemId: id,
        reorderPoint: body.reorder_point,
        ...(body.reorder_point === null ? { clear: ['reorder_point'] } : {}),
      });
      return ok({ id });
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

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404, 'not_found');

    const sb = await createClient();
    const detail = await loadMobileItemDetail(sb, session.organizationId, id);
    if (!detail) return fail('Inventory item not found', 404, 'not_found');
    return ok(detail);
  } catch (error) {
    return fromError(error);
  }
}

/**
 * Soft-remove an item from the handheld. The RPC is a conditional transition
 * on `removed_at is null`, so a replayed remove raises rather than removing
 * twice; that raise is a routine 409 here, not an incident. No ledger claim.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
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
        return fail('You cannot remove items', 403, 'forbidden');
      }
      await softRemoveInventoryItem(sb, { itemId: id, reason: null });
      // Removing writes no count, so the minute sweep cannot see it.
      scheduleLowStockRefresh(session.organizationId);
      return ok({ id });
    } catch (error) {
      // `soft_remove_inventory_item` raises this exact `forbidden:` message when
      // the row is already removed, which `fromRpcError` would read as a 403.
      // A replayed remove is a conflict, not a permission problem, so match the
      // RPC's full message and map it to 409 before falling through.
      if (
        error instanceof Error &&
        error.message.includes('forbidden: item not found in org or already removed')
      ) {
        return fail('This item was already removed', 409, 'already_removed');
      }
      return error instanceof Error ? fromRpcError(error) : fromError(error);
    }
  } catch (error) {
    return fromError(error);
  }
}
