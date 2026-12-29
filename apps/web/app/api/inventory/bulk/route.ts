import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { audit } from '@/lib/audit/log';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import {
  bulkApplyInventoryChanges,
  bulkSoftRemoveInventoryItems,
  bulkUpdateInventoryMetadata,
  type BulkResult,
} from '@/lib/inventory/writes';
import { BULK_TARGET_MAX_ROWS, setItemTargets } from '@/lib/inventory/bulk-targets';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';
import { inventoryBulkSchema } from '@/lib/validation/schemas';

/**
 * Bulk inventory routes.
 *
 *   - POST routes bulk **inventory changes** (deltas) through the atomic
 *     `bulk_apply_inventory_changes` RPC. Returns 200 on full success and 400
 *     when the transaction rolled back, forwarding the per-row error array.
 *   - PATCH applies a bulk **metadata** action (set reorder point, change
 *     category, move zone, delete) across selected items. Used by the
 *     inventory grid's selection toolbar.
 */

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = inventoryBulkSchema.parse(await req.json());
    const supabase = await createClient();
    const payload = body.changes.map((c) => ({
      item: c.item,
      delta: c.delta,
      source: c.source,
      resolution_proof: c.proof ?? { kind: 'user_stated' as const, ref_id: null },
    }));
    const result: BulkResult = await bulkApplyInventoryChanges(supabase, payload);
    if (!result.ok) return ok(result, { status: 400 });
    return ok(result);
  } catch (err) {
    return fromError(err);
  }
}

const patchBaseSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
});

// Spelled out rather than extended from the base so the row cap can come from
// the shared target helper: Argus's set-item-targets card refuses at the same
// number this route does instead of carrying its own copy of 500.
const setReorderSchema = z.object({
  action: z.literal('set_reorder_point'),
  ids: z.array(z.string().uuid()).min(1).max(BULK_TARGET_MAX_ROWS),
  reorder_point: z.number().int().min(0).nullable(),
});

// Per-item par levels in one request — each row can carry a *different* value
// (the single-value set_reorder_point can't). Backs the room-level "Save par
// levels" save so a room's edits commit in one call. (PM-176)
const setReorderPointsSchema = z.object({
  action: z.literal('set_reorder_points'),
  pairs: z
    .array(z.object({ id: z.string().uuid(), reorder_point: z.number().int().min(0).nullable() }))
    .min(1)
    .max(500),
});

const setCategorySchema = patchBaseSchema.extend({
  action: z.literal('set_category'),
  category: z.string().min(1).nullable(),
});

const setZoneSchema = patchBaseSchema.extend({
  action: z.literal('set_zone'),
  zone_id: z.string().uuid().nullable(),
});

const deleteSchema = patchBaseSchema.extend({
  action: z.literal('delete'),
});

const patchBodySchema = z.discriminatedUnion('action', [
  setReorderSchema,
  setReorderPointsSchema,
  setCategorySchema,
  setZoneSchema,
  deleteSchema,
]);

export async function PATCH(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = patchBodySchema.parse(await req.json());
    if (session.role === 'staff' && body.action === 'delete') {
      return fail('Forbidden', 403);
    }
    const supabase = await createClient();

    // Each branch goes through an atomic bulk RPC (migration 0106): one
    // transaction, so a single bad row rolls the whole batch back and returns
    // { ok:false, rolledBack:true } rather than leaving a partial commit (the
    // atomicity this route's earlier per-item Promise.all loops lacked). A
    // rolled-back batch is surfaced as 400 with the error envelope.
    if (body.action === 'delete') {
      const result = await bulkSoftRemoveInventoryItems(
        supabase,
        body.ids.map((id) => ({ id, reason: 'bulk_delete' })),
      );
      if (!result.ok) return ok(result, { status: 400 });
      await audit(session, 'bulk_inventory_action', {
        target_type: 'inventory_items',
        metadata: { action: 'soft_remove', count: body.ids.length },
      });
      // Removing writes no count, so the minute sweep cannot see it.
      scheduleLowStockRefresh(session.organizationId);
      return ok({ deleted: body.ids.length });
    }

    if (body.action === 'set_reorder_points') {
      const result = await bulkUpdateInventoryMetadata(
        supabase,
        body.pairs.map((p) => ({ id: p.id, reorderPoint: p.reorder_point })),
      );
      if (!result.ok) return ok(result, { status: 400 });
      await audit(session, 'bulk_inventory_action', {
        target_type: 'inventory_items',
        metadata: { action: 'set_reorder_points', count: body.pairs.length },
      });
      return ok({ updated: body.pairs.length });
    }

    // One target across the selection goes through the shared helper, which owns
    // the rolled-back check and the audit row so Argus's set-item-targets action
    // cannot drift from this branch.
    if (body.action === 'set_reorder_point') {
      const outcome = await setItemTargets(supabase, session, {
        itemIds: body.ids,
        reorderPoint: body.reorder_point,
      });
      if (!outcome.ok) return ok(outcome.result, { status: 400 });
      return ok({ updated: body.ids.length });
    }

    const metadataPatch: {
      category?: string | null;
      zoneId?: string | null;
    } = {};
    if (body.action === 'set_category') metadataPatch.category = body.category;
    if (body.action === 'set_zone') metadataPatch.zoneId = body.zone_id;

    const result = await bulkUpdateInventoryMetadata(
      supabase,
      body.ids.map((id) => ({ id, ...metadataPatch })),
    );
    if (!result.ok) return ok(result, { status: 400 });
    await audit(session, 'bulk_inventory_action', {
      target_type: 'inventory_items',
      metadata: { action: body.action, count: body.ids.length },
    });
    return ok({ updated: body.ids.length });
  } catch (err) {
    return fromError(err);
  }
}
