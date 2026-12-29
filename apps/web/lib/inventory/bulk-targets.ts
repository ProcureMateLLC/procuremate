/**
 * Setting one target level (par) across several stock rows at once — the single
 * implementation behind the bulk PATCH route's `set_reorder_point` branch and
 * Argus's set-item-targets action.
 *
 * It is shared because three details are easy to get wrong independently:
 *
 *  - `bulkUpdateInventoryMetadata` RETURNS `{ ok: false, rolledBack: true }` for
 *    a failed batch rather than throwing, so a caller that ignores `ok` reports
 *    a success for a write that undid itself.
 *  - the `bulk_inventory_action` audit row is the only trace a bulk change
 *    leaves; drop it and the change is invisible in the activity log.
 *  - the RPC coalesces nulls, so a null target means "leave it alone", never
 *    "clear it" — clearing a target needs `p_clear`, which the batch RPC has no
 *    parameter for. Callers that mean "set" must pass a number.
 */
import { audit } from '@/lib/audit/log';
import type { SessionContext } from '@/lib/auth/session';
import { bulkUpdateInventoryMetadata, type BulkRpcResult } from '@/lib/inventory/writes';

/** The PATCH route's per-request row cap, shared so every caller refuses at the same number. */
export const BULK_TARGET_MAX_ROWS = 500;

type Sb = Parameters<typeof bulkUpdateInventoryMetadata>[0];

export interface SetItemTargetsResult {
  /** False when the batch rolled back — nothing was written and nothing was audited. */
  ok: boolean;
  /** Rows the RPC reported writing. The batch is atomic, so on success this is all of them. */
  updated: number;
  /** The RPC envelope verbatim, so a caller can forward its per-row error array. */
  result: BulkRpcResult;
}

export async function setItemTargets(
  sb: Sb,
  session: SessionContext,
  args: {
    itemIds: string[];
    /** The new par. Null is the route's "leave it unchanged" case, not a clear. */
    reorderPoint: number | null;
  },
): Promise<SetItemTargetsResult> {
  const result = await bulkUpdateInventoryMetadata(
    sb,
    args.itemIds.map((id) => ({ id, reorderPoint: args.reorderPoint })),
  );
  if (!result.ok) return { ok: false, updated: 0, result };
  await audit(session, 'bulk_inventory_action', {
    target_type: 'inventory_items',
    metadata: { action: 'set_reorder_point', count: args.itemIds.length },
  });
  return { ok: true, updated: result.results?.length ?? args.itemIds.length, result };
}
