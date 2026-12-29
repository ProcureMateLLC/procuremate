import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  updateInventoryMetadata,
  softRemoveInventoryItem,
  setInventoryUnitCost,
} from '@/lib/inventory/writes';
import { getInventoryItem } from '@/lib/inventory/reads';
import { clearFieldsFromPatch } from '@/lib/inventory/clear-fields';
import { isUuid } from '@/lib/api/is-uuid';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

const INT4_MAX = 2_147_483_647;
const patchSchema = z.object({
  display_name: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().max(100).nullable().optional(),
  zone_id: z.string().uuid().nullable().optional(),
  location_id: z.string().uuid().nullable().optional(),
  reorder_point: z.number().int().nonnegative().max(INT4_MAX).nullable().optional(),
  unit: z.string().trim().max(50).nullable().optional(),
  primary_vendor: z.string().trim().max(200).nullable().optional(),
  brand: z.string().trim().max(200).nullable().optional(),
  // What you pay per unit — the input the savings engine compares against.
  // Omit to leave unchanged; send null to clear. Rides its own RPC because
  // update_inventory_metadata does not own this column.
  unit_cost: z.number().nonnegative().max(1_000_000).nullable().optional(),
});

// The undo toast and bulk delete send `{"reason": null}` when no reason is
// typed, so null must validate (plain .optional() rejected it — every
// no-reason delete 422'd).
const deleteSchema = z.object({ reason: z.string().trim().max(500).nullable().optional() });

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);

    const supabase = await createClient();
    const data: unknown = await getInventoryItem(supabase, session.organizationId, id);
    if (!data) return fail('Inventory item not found', 404);
    return ok(data);
  } catch (e) {
    return fromError(e);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);

    let body: z.infer<typeof patchSchema>;
    let clear: ReturnType<typeof clearFieldsFromPatch>;
    try {
      // Tolerate an empty body ({}); a non-empty but malformed body throws a
      // SyntaxError -> 400 via fromError. Then validate the shape.
      const text = await req.text();
      const raw: unknown = text.trim() ? JSON.parse(text) : {};
      body = patchSchema.parse(raw);
      // An explicit null means "blank this out"; an omitted key means "leave it".
      // Read that off the RAW body — Zod cannot tell the two apart afterwards.
      clear = clearFieldsFromPatch(
        raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {},
      );
    } catch (e) {
      return fromError(e);
    }

    try {
      const supabase = await createClient();
      await updateInventoryMetadata(supabase, {
        clear,
        itemId: id,
        displayName: body.display_name,
        category: body.category,
        zoneId: body.zone_id ?? null,
        locationId: body.location_id ?? null,
        reorderPoint: body.reorder_point ?? null,
        unit: body.unit ?? null,
        primaryVendor: body.primary_vendor ?? null,
        brand: body.brand ?? null,
      });
      // Distinguish "not sent" from "cleared": undefined leaves the price alone,
      // an explicit null wipes it. POST /api/inventory already persists this on
      // create, so without it here an add-then-edit silently lost the price.
      if (body.unit_cost !== undefined) {
        await setInventoryUnitCost(supabase, { itemId: id, unitCost: body.unit_cost });
      }
      return ok({ id });
    } catch (e) {
      return e instanceof Error ? fromRpcError(e) : fromError(e);
    }
  } catch (error) {
    return fromError(error);
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);

    let body: z.infer<typeof deleteSchema>;
    try {
      // DELETE often has no body — tolerate empty; reject malformed (-> 400).
      const text = await req.text();
      body = deleteSchema.parse(text.trim() ? JSON.parse(text) : {});
    } catch (e) {
      return fromError(e);
    }

    try {
      const supabase = await createClient();
      await softRemoveInventoryItem(supabase, { itemId: id, reason: body.reason });
      // Removing writes no count, so the minute sweep cannot see it.
      scheduleLowStockRefresh(session.organizationId);
      return new Response(null, { status: 204 });
    } catch (e) {
      return e instanceof Error ? fromRpcError(e) : fromError(e);
    }
  } catch (error) {
    return fromError(error);
  }
}
