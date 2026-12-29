import { type NextRequest } from 'next/server';
import { z } from 'zod';
import type { Database } from '@procuremate/shared-types/database.types';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { loadCanonicalCatalog } from '@/lib/inventory/canonical-catalog-load';
import { sourceSchema } from '@/lib/validation/schemas';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import {
  createInventoryItem,
  updateInventoryMetadata,
  bulkApplyInventoryChanges,
} from '@/lib/inventory/writes';

export const dynamic = 'force-dynamic';

type Source = Database['public']['Enums']['inventory_change_source_t'];

const rowSchema = z.object({
  display_name: z.string().min(1),
  category: z.string().optional(),
  quantity_on_hand: z.number().int().min(0).default(0),
  reorder_point: z.number().int().min(0).optional().nullable(),
  // The unit a row is counted in (case, pack, box, ea…). Optional in the CSV;
  // when absent we inherit the canonical's unit_of_measure so a stocked row
  // never falls back to a bare "units" in the grid.
  unit: z.string().optional(),
  source: sourceSchema.optional(),
});

const bodySchema = z.object({
  rows: z.array(rowSchema).min(1).max(2000),
});

/**
 * Bulk inventory import (CSV). Classifies each row against canonical_items for
 * the org's vertical and:
 *   - Rejects all rows whose display_name has no canonical/alt-name match
 *     (hard limit #4 — never write from ambiguous input).
 *   - Creates new inventory_items via the gated `create_inventory_item` RPC.
 *   - Pushes adjustments for matched-and-existing rows into a single atomic
 *     `bulk_apply_inventory_changes` call with proof `user_stated`.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (session.role === 'staff') return fail('Forbidden', 403);

    const body = bodySchema.parse(await req.json());
    const supabase = await createClient();

    const canonicals = await loadCanonicalCatalog(supabase, session.vertical);

    const lookup = new Map<string, { id: string; unit: string | null }>();
    for (const c of canonicals) {
      const entry = { id: c.id, unit: c.unit_of_measure };
      lookup.set(c.canonical_name.toLowerCase(), entry);
      for (const alt of c.alt_names ?? []) {
        lookup.set(alt.toLowerCase(), entry);
      }
    }

    // Phase 1: classify each row against the canonical map (in memory).
    const unmatched: string[] = [];
    const matched: {
      canonicalId: string;
      canonicalUnit: string | null;
      row: z.infer<typeof rowSchema>;
    }[] = [];
    for (const row of body.rows) {
      const m = lookup.get(row.display_name.toLowerCase());
      if (!m) {
        unmatched.push(row.display_name);
        continue;
      }
      matched.push({ canonicalId: m.id, canonicalUnit: m.unit, row });
    }

    // Hard limit #4: never write from ambiguous input.
    if (unmatched.length > 0) {
      return ok({ inserted: 0, updated: 0, unmatched }, { status: 400 });
    }

    // Existing-item check in ONE query, keyed by display_name. This replaces a
    // per-row SELECT inside the loop (up to 2000 round-trips on a large import).
    const names = [...new Set(matched.map((m) => m.row.display_name))];
    const existingByName = new Map<string, string>();
    if (names.length > 0) {
      const { data: existingRows } = (await supabase
        .from('inventory_items')
        .select('id, display_name')
        .eq('organization_id', session.organizationId)
        .in('display_name', names)
        .is('removed_at', null)) as { data: { id: string; display_name: string }[] | null };
      for (const e of existingRows ?? []) {
        // ≤1 expected per name (matches the old .maybeSingle()); keep the first.
        if (!existingByName.has(e.display_name)) existingByName.set(e.display_name, e.id);
      }
    }

    // Split matched rows into existing-adjust vs new-create using the prefetched map.
    const toCreate: {
      canonicalId: string;
      canonicalUnit: string | null;
      row: z.infer<typeof rowSchema>;
    }[] = [];
    const toAdjust: { existingId: string; row: z.infer<typeof rowSchema> }[] = [];
    for (const m of matched) {
      const existingId = existingByName.get(m.row.display_name);
      if (existingId) toAdjust.push({ existingId, row: m.row });
      else
        toCreate.push({ canonicalId: m.canonicalId, canonicalUnit: m.canonicalUnit, row: m.row });
    }

    // Phase 2: creates in parallel.
    const created = await Promise.all(
      toCreate.map(async (c) => {
        const id = await createInventoryItem(supabase, {
          canonicalItemId: c.canonicalId,
          displayName: c.row.display_name,
          initialQuantity: c.row.quantity_on_hand,
          source: c.row.source ?? ('manual' satisfies Source),
        });
        // create_inventory_item only stores canonical/name/qty/source — persist the
        // CSV unit (or the canonical's default) and reorder point via the gated
        // metadata RPC, so imported rows never display a bare "units". Best-effort:
        // the item exists either way and the user can edit it later.
        const picked = c.row.unit?.trim();
        const unit = picked && picked.length > 0 ? picked : c.canonicalUnit;
        const reorderPoint = c.row.reorder_point ?? null;
        if (unit || reorderPoint !== null) {
          await updateInventoryMetadata(supabase, { itemId: id, unit: unit ?? null, reorderPoint });
        }
        return id;
      }),
    );

    // Phase 3: adjustments in a single atomic bulk call.
    const bulkPayload = toAdjust.map((a) => ({
      item: a.existingId,
      delta: a.row.quantity_on_hand,
      source: a.row.source ?? ('manual' satisfies Source),
      resolution_proof: { kind: 'user_stated' as const, ref_id: null },
    }));
    const bulk = bulkPayload.length
      ? await bulkApplyInventoryChanges(supabase, bulkPayload)
      : { ok: true, results: [] as { change_id: string }[] };

    if ('ok' in bulk && !bulk.ok) {
      return ok({ inserted: created.length, updated: 0, bulk }, { status: 400 });
    }
    return ok({ inserted: created.length, updated: bulkPayload.length });
  } catch (err) {
    return fromError(err);
  }
}
