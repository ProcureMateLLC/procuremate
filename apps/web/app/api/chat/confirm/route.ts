// POST /api/chat/confirm — batch-add inventory from parsed items.
//
// This backs the add-item sheet's "Describe it" (natural-language) and photo
// flows: the client POSTs the rows the user reviewed and we stock them. It is
// NOT the chat-panel confirm — write proposals from /api/chat/turn are confirmed
// via /api/chat/proposals/[messageId]/confirm. This route and /api/chat/parse
// are load-bearing for components/inventory/add-item-sheet.tsx.
import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, fromError, ok } from '@/lib/api/respond';
import { loadCanonicalCatalog } from '@/lib/inventory/canonical-catalog-load';
import { resolveOrCreateCanonical } from '@/lib/inventory/resolve-canonical';
import { seedRecommendedPars } from '@/lib/par/seed-pars-load';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import {
  createInventoryItem,
  setInventoryUnitCost,
  updateInventoryMetadata,
} from '@/lib/inventory/writes';
import { logger } from '@/lib/logger';
import { BODY_LIMIT_DEFAULT } from '@/lib/api/body-limit';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { assertSameOrigin } from '@/lib/api/csrf';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const schema = z.object({
  items: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        quantity: z.number().int().min(0),
        unit: z.string().max(50).optional(),
        // Best-fit category from the parse step; auto-assigned onto the item.
        category: z.string().max(100).optional(),
        // Optional details from the confirm step's "Details" expander (PM-294) —
        // the fields the retired "Type it in" form used to collect.
        brand: z.string().max(120).optional().nullable(),
        vendor: z.string().max(120).optional().nullable(),
        reorder_point: z.number().int().nonnegative().optional().nullable(),
        unit_cost: z.number().nonnegative().optional().nullable(),
      }),
    )
    .min(1)
    .max(100),
  // The room every scanned/described item is stocked into. Required (PM-168):
  // an add must never silently land in Unassigned — the sheet blocks submission
  // until a room is picked, and this backstops any other caller.
  location_id: z.string().uuid({ message: 'Pick a room for these items first' }),
});

export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    // Handler-side streaming ceiling also catches chunked bodies without a
    // Content-Length header; middleware's header guard alone cannot.
    const body = schema.parse(await readBoundedJson(req, BODY_LIMIT_DEFAULT));
    const supabase = await createClient();
    const service = createServiceRoleClient();

    // Load the vertical catalog once. For each reviewed row, match the name and
    // — on a miss — auto-create a canonical from the user's own input, so the
    // add NEVER fails on an incomplete catalog. Same "hard-limit #4" strategy as
    // the manual single-item add in /api/inventory; both share
    // resolveOrCreateCanonical.
    const canonicalList = await loadCanonicalCatalog(supabase, session.vertical);

    const ids: string[] = [];
    for (const it of body.items) {
      const resolved = await resolveOrCreateCanonical(supabase, service, {
        vertical: session.vertical,
        displayName: it.name,
        unit: it.unit,
        category: it.category,
        canonicals: canonicalList,
        orgId: session.organizationId,
      });
      const id = await createInventoryItem(supabase, {
        canonicalItemId: resolved.id,
        displayName: resolved.displayName,
        initialQuantity: it.quantity,
        source: 'manual',
        locationId: body.location_id,
      });
      ids.push(id);

      // create_inventory_item only stores canonical/name/qty/source/location —
      // persist the user's stated unit (item 3), the auto-assigned category
      // (item 6), and any confirm-step details (PM-294: brand/vendor/reorder)
      // via the gated metadata RPC. Best-effort: the item exists either way and
      // the user can edit it later.
      const trimmedUnit = it.unit?.trim();
      const unit = trimmedUnit && trimmedUnit.length > 0 ? trimmedUnit : resolved.unit;
      const category = resolved.category ?? it.category ?? null;
      const brand = it.brand?.trim() ? it.brand.trim() : null;
      const vendor = it.vendor?.trim() ? it.vendor.trim() : null;
      const reorderPoint = it.reorder_point ?? null;
      if (unit || category || brand || vendor || reorderPoint !== null) {
        try {
          await updateInventoryMetadata(supabase, {
            itemId: id,
            unit,
            category,
            brand,
            primaryVendor: vendor,
            reorderPoint,
          });
        } catch (err) {
          // error, not warn: this now carries user-typed brand/vendor/reorder
          // (PM-294 details expander), so a systemic failure silently discards
          // explicit intent — surface it for the team rather than hide it.
          logger.error('chat confirm metadata patch failed', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // Real unit price (PM-257) — separate gated RPC, same best-effort posture.
      if (it.unit_cost != null) {
        try {
          await setInventoryUnitCost(supabase, { itemId: id, unitCost: it.unit_cost });
        } catch (err) {
          // error, not warn: unit_cost is user-entered and drives savings math.
          logger.error('chat confirm unit-cost patch failed', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // PM-432: newly stocked items get a recommended target immediately, so a
    // facility that just finished onboarding + first scan is never all-red
    // against unset pars. Best-effort — target seeding must never fail an add.
    try {
      await seedRecommendedPars(supabase, session.organizationId);
    } catch (err) {
      logger.warn('recommended par seeding after add failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return ok({ inserted: ids.length, ids });
  } catch (err) {
    return fromError(err);
  }
}
