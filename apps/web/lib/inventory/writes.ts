import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

type Source = Database['public']['Enums']['inventory_change_source_t'];

export type ResolutionProof =
  | { kind: 'user_stated'; ref_id?: string | null }
  | { kind: 'user_confirmed'; ref_id?: string | null }
  | { kind: 'invoice'; ref_id: string }
  | { kind: 'vision_high'; ref_id: string }
  | { kind: 'vision_verified'; ref_id: string };

type Sb = Pick<SupabaseClient, 'rpc'>;

function unwrap<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data as T;
}

/**
 * Set an item's manually-entered unit price (PM-257). inventory_items is a gated
 * table, so the write goes through the org-guarded set_inventory_unit_cost RPC
 * rather than a direct client UPDATE. Pass null to clear the price.
 */
export async function setInventoryUnitCost(
  sb: Sb,
  args: { itemId: string; unitCost: number | null },
): Promise<void> {
  unwrap(
    await sb.rpc('set_inventory_unit_cost', {
      p_item: args.itemId,
      p_unit_cost: args.unitCost,
    }),
  );
}

export async function createInventoryItem(
  sb: Sb,
  args: {
    canonicalItemId: string;
    displayName: string;
    initialQuantity: number;
    source: Source;
    zoneId?: string | null;
    locationId?: string | null;
  },
): Promise<string> {
  return unwrap(
    await sb.rpc('create_inventory_item', {
      p_canonical_item_id: args.canonicalItemId,
      p_display_name: args.displayName,
      p_initial_quantity: args.initialQuantity,
      p_source: args.source,
      p_zone_id: args.zoneId ?? null,
      // Omitted when null so the RPC falls back to the org's Unassigned location.
      ...(args.locationId ? { p_room_id: args.locationId } : {}),
    }),
  );
}

/**
 * An RPC refusal with the parts PostgREST sends besides the message: the
 * SQLSTATE or PostgREST code, and the `detail` a function raised. `unwrap` keeps
 * only the message; a caller that branches on these needs them.
 */
export class InventoryRpcError extends Error {
  readonly code: string | null;
  readonly details: string | null;

  constructor(error: { message: string; code?: string | null; details?: string | null }) {
    super(error.message);
    this.name = 'InventoryRpcError';
    this.code = error.code ?? null;
    this.details = error.details ?? null;
  }
}

/**
 * Add the product a camera reading saw to the reading's room with the count on
 * the shelf now; the reading closes without its change (migration
 * 20261012180000). Returns the new room row, or the earlier one on a retry by the
 * same person. A refusal throws `InventoryRpcError`: "already on the list" names
 * that row's id in `details`.
 */
export async function addCameraReadingToRoom(
  sb: Pick<SupabaseClient<Database>, 'rpc'>,
  args: { resultId: string; canonicalItemId: string; displayName: string; quantity: number },
): Promise<string> {
  const { data, error } = await sb.rpc('add_camera_reading_to_room', {
    p_result: args.resultId,
    p_canonical_item_id: args.canonicalItemId,
    p_display_name: args.displayName,
    p_quantity: args.quantity,
  });
  if (error) throw new InventoryRpcError(error);
  // The generated type says a uuid comes back; a NULL would still be no row.
  if (data === null)
    throw new InventoryRpcError({ message: 'add_camera_reading_to_room returned no row' });
  return data;
}

export async function applyInventoryChange(
  sb: Sb,
  args: { itemId: string; delta: number; source: Source; proof: ResolutionProof },
): Promise<string> {
  return unwrap(
    await sb.rpc('apply_inventory_change_v2', {
      p_item: args.itemId,
      p_delta: args.delta,
      p_source: args.source,
      p_resolution_proof: { ...args.proof, ref_id: args.proof.ref_id ?? null },
    }),
  );
}

export async function softRemoveInventoryItem(
  sb: Sb,
  args: { itemId: string; reason?: string | null },
): Promise<void> {
  unwrap(
    await sb.rpc('soft_remove_inventory_item', {
      p_item: args.itemId,
      p_reason: args.reason ?? null,
    }),
  );
}

/** Inverse of softRemoveInventoryItem — backs the undo toast's restore. */
export async function restoreInventoryItem(sb: Sb, args: { itemId: string }): Promise<void> {
  unwrap(await sb.rpc('restore_inventory_item', { p_item: args.itemId }));
}

/**
 * Reverse one applied count change (PM-451): writes a NEW 'correction' row
 * negating the original, linked by undo_of_change_id — history is never
 * edited or erased. The RPC enforces once-only (partial unique index behind a
 * row lock) and refuses corrections, transfer legs, and reversals that would
 * drive a count negative. Returns the correction's change id.
 */
export async function undoInventoryChange(sb: Sb, args: { changeId: string }): Promise<string> {
  return unwrap(await sb.rpc('undo_inventory_change', { p_change: args.changeId }));
}

/**
 * Columns `updateInventoryMetadata` can blank out. Everything else keeps the
 * "null means leave unchanged" contract every other caller relies on.
 */
export type InventoryClearField =
  'category' | 'zone_id' | 'reorder_point' | 'unit' | 'primary_vendor' | 'brand';

export async function updateInventoryMetadata(
  sb: Sb,
  args: {
    itemId: string;
    displayName?: string;
    category?: string | null;
    zoneId?: string | null;
    reorderPoint?: number | null;
    unit?: string | null;
    primaryVendor?: string | null;
    brand?: string | null;
    locationId?: string | null;
    /**
     * Columns to null out. The RPC coalesces nulls, so passing `null` alone
     * only ever meant "leave unchanged" — clearing has to be asked for by name
     * (migration 20260727182834).
     */
    clear?: InventoryClearField[];
  },
): Promise<void> {
  unwrap(
    await sb.rpc('update_inventory_metadata', {
      p_item: args.itemId,
      p_display_name: args.displayName ?? null,
      p_category: args.category ?? null,
      p_zone_id: args.zoneId ?? null,
      p_reorder_point: args.reorderPoint ?? null,
      p_unit: args.unit ?? null,
      p_primary_vendor: args.primaryVendor ?? null,
      p_brand: args.brand ?? null,
      ...(args.locationId ? { p_room_id: args.locationId } : {}),
      ...(args.clear && args.clear.length > 0 ? { p_clear: args.clear } : {}),
    }),
  );
}

export type BulkResult =
  | { ok: true; results: { change_id: string }[] }
  | {
      ok: false;
      rolledBack: true;
      attempted: number;
      errors: { index: number; error: string }[];
    };

export async function bulkApplyInventoryChanges(
  sb: Sb,
  changes: {
    item: string;
    delta: number;
    source: Source;
    resolution_proof: ResolutionProof;
  }[],
): Promise<BulkResult> {
  return unwrap(await sb.rpc('bulk_apply_inventory_changes', { p_changes: changes })) as BulkResult;
}

export async function confirmInvoiceParse(
  sb: Sb,
  args: { invoiceId: string; confirmedLines: Record<string, unknown>[] },
): Promise<void> {
  unwrap(
    await sb.rpc('confirm_invoice_parse', {
      p_invoice: args.invoiceId,
      p_confirmed_lines: args.confirmedLines,
    }),
  );
}

export async function acceptVisionDetection(
  sb: Sb,
  args: { cameraEventId: string; detections: Record<string, unknown>[] },
): Promise<void> {
  unwrap(
    await sb.rpc('accept_vision_detection', {
      p_camera_event: args.cameraEventId,
      p_detections: args.detections,
    }),
  );
}

export async function snoozeRecommendation(
  sb: Sb,
  args: { recId: string; until: string },
): Promise<void> {
  unwrap(await sb.rpc('snooze_recommendation', { p_rec: args.recId, p_until: args.until }));
}

/**
 * Dismiss every camera decision still awaiting review — the Camera review
 * "Dismiss all" control (PM-456). One set-based RPC (`vision.accept`-gated,
 * caller's org only) because the queue can hold hundreds of rows and a per-row
 * loop inside one request would time out. Dismissing discards: counts never
 * change. Pass cameraId to clear only one camera's decisions. Returns how many
 * rows were dismissed.
 */
export async function rejectAllInferenceResults(
  sb: Sb,
  args: { cameraId?: string | null } = {},
): Promise<number> {
  return unwrap(
    await sb.rpc('reject_all_inference_results', {
      p_camera: args.cameraId ?? null,
    }),
  );
}

export async function setOrgSetting(sb: Sb, args: { key: string; value: unknown }): Promise<void> {
  unwrap(
    await sb.rpc('set_org_setting', {
      p_key: args.key,
      p_value: args.value,
    }),
  );
}

export async function unsnoozeRecommendation(sb: Sb, args: { recId: string }): Promise<void> {
  unwrap(await sb.rpc('unsnooze_recommendation', { p_rec: args.recId }));
}

// ── Batch RPCs (migration 0106, live on prod) ───────────────────────────────
// Atomic jsonb-array RPCs mirroring bulk_apply_inventory_changes — one
// transaction, `forbidden:*` re-raised, any other per-row error rolls the whole
// batch back. Same loose `sb.rpc` call style as the writers above. These two are
// the only batch RPCs in use: they back inventory/bulk PATCH, which explicitly
// wanted atomicity. (Earlier drafts also added transfer/create/vendor/engine
// batch RPCs, but every other call site needs partial-success or per-item side
// effects an atomic batch can't preserve, so those were removed — see the spec.)
export interface BulkRpcResult {
  ok: boolean;
  results?: unknown[];
  rolledBack?: boolean;
  attempted?: number;
  errors?: { index: number; error: string }[];
}

/** Batch metadata patch — replaces the per-item updateInventoryMetadata loop. */
export async function bulkUpdateInventoryMetadata(
  sb: Sb,
  items: {
    id: string;
    displayName?: string | null;
    category?: string | null;
    zoneId?: string | null;
    reorderPoint?: number | null;
    unit?: string | null;
    primaryVendor?: string | null;
    brand?: string | null;
    roomId?: string | null;
  }[],
): Promise<BulkRpcResult> {
  const p_items = items.map((i) => ({
    id: i.id,
    display_name: i.displayName ?? null,
    category: i.category ?? null,
    zone_id: i.zoneId ?? null,
    reorder_point: i.reorderPoint ?? null,
    unit: i.unit ?? null,
    primary_vendor: i.primaryVendor ?? null,
    brand: i.brand ?? null,
    room_id: i.roomId ?? null,
  }));
  return unwrap(await sb.rpc('bulk_update_inventory_metadata', { p_items })) as BulkRpcResult;
}

/** Batch soft-remove — replaces the per-item softRemoveInventoryItem loop. */
export async function bulkSoftRemoveInventoryItems(
  sb: Sb,
  items: { id: string; reason?: string | null }[],
): Promise<BulkRpcResult> {
  const p_items = items.map((i) => ({ id: i.id, reason: i.reason ?? null }));
  return unwrap(await sb.rpc('bulk_soft_remove_inventory_items', { p_items })) as BulkRpcResult;
}

export interface BulkMoveResult {
  ok: boolean;
  moved?: number;
  skipped?: number;
  rolledBack?: boolean;
  error?: string;
}

/**
 * PM-332: relocate many items to one room in a single atomic call. The whole
 * order lands or nothing does (a failure anywhere rolls the batch back), so a
 * partial move can never strand half an order. Delegates per item to
 * apply_transfer / update_inventory_metadata server-side.
 */
export async function bulkMoveToRoom(
  sb: Sb,
  toRoomId: string,
  itemIds: string[],
): Promise<BulkMoveResult> {
  return unwrap(
    await sb.rpc('bulk_move_to_room', { p_to_room_id: toRoomId, p_item_ids: itemIds }),
  ) as BulkMoveResult;
}

export interface MergeSkusSummary {
  rows_combined: number;
  rows_repointed: number;
  survivor_total_quantity: number;
}

/**
 * PM-253: merge one canonical SKU into another across all rooms. Destructive
 * (the org-guarded RPC combines rows and repoints children), no undo.
 */
export async function mergeInventorySkus(
  sb: Sb,
  args: { loserCanonicalId: string; survivorCanonicalId: string },
): Promise<MergeSkusSummary> {
  return unwrap(
    await sb.rpc('merge_inventory_skus', {
      p_loser_canonical_id: args.loserCanonicalId,
      p_survivor_canonical_id: args.survivorCanonicalId,
    }),
  ) as MergeSkusSummary;
}
