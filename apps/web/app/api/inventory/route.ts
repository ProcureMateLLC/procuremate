import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { inventoryCreateSchema } from '@/lib/validation/schemas';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  createInventoryItem,
  updateInventoryMetadata,
  setInventoryUnitCost,
} from '@/lib/inventory/writes';
import { listInventory } from '@/lib/inventory/reads';
import { resolveOrCreateCanonical } from '@/lib/inventory/resolve-canonical';
import { logger } from '@/lib/logger';
import { assertSameOrigin } from '@/lib/api/csrf';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { selectedProductSchema, selectedProductIdentity } from '@/lib/inventory/selected-product';
import { detectRetailer } from '@/lib/ordering/retailer';
import { listingImage } from '@/lib/buy/catalogue-search';
import { ensureRetailerVendor } from '@/lib/ordering/orders-load';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

export async function GET(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const url = new URL(req.url);
    const supabase = await createClient();

    const data = await listInventory(supabase, session.organizationId, {
      zoneId: url.searchParams.get('zone') ?? undefined,
      locationId: url.searchParams.get('location') ?? undefined,
      category: url.searchParams.get('category') ?? undefined,
      search: url.searchParams.get('q') ?? undefined,
    });
    return ok(data);
  } catch (e) {
    return fromError(e);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const input: unknown = await req.json();
    const supabase = await createClient();

    if (typeof input === 'object' && input !== null && 'selectedProduct' in input) {
      if (session.role === 'staff')
        return fail('Only owners and managers can choose a store', 403, 'capability');
      const csrf = assertSameOrigin(req);
      if (csrf) return csrf;
      const gated = await requireRestockAccess();
      if (gated) return gated;
      if (Object.keys(input).length !== 1)
        return fail('A listing selection cannot change stock', 422);
      const selected = selectedProductSchema.parse(input.selectedProduct);
      const retailer = detectRetailer(selected.productUrl)!;
      const vendor = await ensureRetailerVendor(
        supabase,
        session.organizationId,
        retailer.retailer,
      );
      const { data, error } = await supabase.rpc('select_inventory_listing_v1', {
        p_input: {
          ...selected,
          ...selectedProductIdentity(selected),
          imageUrl: listingImage(selected.imageUrl),
          vendorId: vendor.id,
        },
      });
      if (error) throw error;
      return ok(
        { ...(data as Record<string, unknown>), vendorId: vendor.id, vendorName: vendor.name },
        { status: 201 },
      );
    }
    const body = inventoryCreateSchema.parse(input);

    // Hard limit #4: never write inventory without a canonical_item_id. Use the
    // client's explicit id if given, else match the display_name against the
    // vertical catalog and auto-create a canonical on a miss so the add never
    // fails. Shared with the natural-language / photo add in /api/chat/confirm.
    let canonicalId = body.canonical_item_id ?? null;
    if (!canonicalId) {
      const resolved = await resolveOrCreateCanonical(supabase, createServiceRoleClient(), {
        vertical: session.vertical,
        displayName: body.display_name,
        category: body.category,
        unit: body.unit,
        orgId: session.organizationId,
      });
      canonicalId = resolved.id;
    }

    const id = await createInventoryItem(supabase, {
      canonicalItemId: canonicalId,
      displayName: body.display_name,
      initialQuantity: body.quantity_on_hand,
      source: body.initial_source ?? 'manual',
      zoneId: body.zone_id ?? null,
      locationId: body.location_id ?? null,
    });

    // create_inventory_item only takes canonical/name/qty/source/zone — the
    // form also sends unit, primary_vendor, reorder_point, category. Persist
    // them via update_inventory_metadata (extended in 0055) so the gated-RPC
    // contract is preserved end-to-end.
    if (
      body.unit !== undefined ||
      body.primary_vendor !== undefined ||
      body.brand !== undefined ||
      body.reorder_point !== undefined ||
      body.category !== undefined
    ) {
      try {
        await updateInventoryMetadata(supabase, {
          itemId: id,
          unit: body.unit ?? null,
          primaryVendor: body.primary_vendor ?? null,
          brand: body.brand ?? null,
          reorderPoint: body.reorder_point ?? null,
          category: body.category ?? null,
        });
      } catch (err) {
        // Non-fatal — the item exists, just without metadata. User can edit later.
        logger.warn('inventory metadata patch failed', {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Manual unit price (PM-257). inventory_items is gated, so this goes through the
    // org-guarded set_inventory_unit_cost RPC. Non-fatal: the item exists regardless
    // of whether the price sticks, so a failure here just logs.
    if (body.unit_cost != null) {
      try {
        await setInventoryUnitCost(supabase, { itemId: id, unitCost: body.unit_cost });
      } catch (err) {
        logger.warn('inventory unit_cost set failed', {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return ok(
      { id, display_name: body.display_name, quantity_on_hand: body.quantity_on_hand },
      { status: 201 },
    );
  } catch (err) {
    return fromError(err);
  }
}
