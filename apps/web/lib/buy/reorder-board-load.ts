// Loader for the restock/reorder board (Location System v2 §3.3). Reads every
// active item with its room + building + par, shapes them into the engine's
// ProductRoomRecord, and runs buildReorderBoard. Kept apart from the pure builder
// so the board logic stays Supabase-free and unit-tested.
import type { SupabaseClient } from '@supabase/supabase-js';
import { buildReorderBoard, type ReorderBoard } from '@/lib/buy/reorder-board';
import { withTransientRetry } from '@/lib/supabase/transient-retry';
import {
  buildItemVerdicts,
  type ItemVerdict,
  type ProductRoomRecord,
} from '@/lib/inventory/reorder-engine';

interface Sb {
  from: SupabaseClient['from'];
}

type Building = { name: string } | { name: string }[] | null;
interface RoomEmbed {
  id: string;
  name: string;
  location_id: string;
  building: Building;
}

interface Row {
  id: string;
  display_name: string | null;
  canonical_item_id: string | null;
  quantity_on_hand: number | null;
  urgency_frozen?: boolean;
  reorder_point: number | null;
  room_id: string | null;
  rooms: RoomEmbed | RoomEmbed[] | null;
}

const PRODUCT_ROOM_READ_BATCH_SIZE = 500;

function buildingName(b: Building): string | undefined {
  return soleRelation(b)?.name;
}

function soleRelation<T>(relation: T | T[] | null | undefined): T | null {
  if (Array.isArray(relation)) {
    return relation.length === 1 ? (relation[0] ?? null) : null;
  }
  return relation ?? null;
}

function unresolvedBuildingId(row: Pick<Row, 'id' | 'room_id'>): string {
  return row.room_id ? `unresolved-room:${row.room_id}` : `unresolved-item:${row.id}`;
}

/**
 * Effective room par for the reorder engine: the configured per-room reorder
 * point, or 0 when none is set. A par of 0 means "no target here" — the engine
 * treats such a room as unmeasured: never short (no shortfall, no buy, no
 * critical), and never a surplus donor (unmeasured stock isn't "spare").
 *
 * PM-432 superseded the PM-160 behavior that substituted a low threshold (5)
 * here so par-less items surfaced as low; the CEO-approved rule is that nothing
 * reads critical/low against a target nobody set. The Buy/restock board AND the
 * per-item verdict path both use this, so a no-par item reads identically —
 * "No target" — on the Buy board, the dashboard, and the Inventory pill.
 */
export function effectivePar(reorderPoint: number | null): number {
  return reorderPoint && reorderPoint > 0 ? reorderPoint : 0;
}

/**
 * The par pair every `ProductRoomRecord` producer must use: the effective par
 * and whether it was actually configured. Built together so the two can never
 * disagree — a record claiming `parExplicit: true` alongside the par-0 "no
 * target" sentinel would have a surface tell the user they set a par of zero.
 */
export function parFields(reorderPoint: number | null): { par: number; parExplicit: boolean } {
  return {
    par: effectivePar(reorderPoint),
    parExplicit: reorderPoint != null && reorderPoint > 0,
  };
}

/**
 * Load every active item's room/building/par, shaped into the engine's record.
 * Exported for pages that need BOTH the board and the per-item verdicts (e.g.
 * the item detail page) so they can run both pure builders on one read instead
 * of loading the org's records twice.
 */
export async function loadProductRoomRecords(
  sb: Sb,
  organizationId: string,
): Promise<ProductRoomRecord[]> {
  // This embed (rooms→locations) is the highest-blast-radius read in the app —
  // it powers the Buy board, Move tab, dashboard Room-issues, and every per-item
  // verdict. Wrap it so a transient PostgREST schema-cache reload after a deploy
  // doesn't 500 all of those at once. See withTransientRetry.
  const rows: Row[] = [];
  let cursor: string | null = null;

  for (;;) {
    const pageCursor = cursor;
    const { data, error } = await withTransientRetry(() => {
      let query = sb
        .from('inventory_items')
        .select(
          'id, display_name, canonical_item_id, quantity_on_hand, urgency_frozen, reorder_point, room_id, rooms(id, name, location_id, building:locations(name))',
        )
        .eq('organization_id', organizationId)
        .is('removed_at', null)
        .order('id', { ascending: true })
        .limit(PRODUCT_ROOM_READ_BATCH_SIZE);
      if (pageCursor) query = query.gt('id', pageCursor);
      return query;
    });
    if (error) throw new Error(error.message);

    const page = (data ?? []) as unknown as Row[];
    rows.push(...page);
    if (page.length < PRODUCT_ROOM_READ_BATCH_SIZE) break;
    const next = page.at(-1)?.id;
    if (!next || next === cursor) {
      throw new Error('Reorder record pagination did not advance');
    }
    cursor = next;
  }

  return rows.map((r) => {
    const room = soleRelation(r.rooms);
    const resolvedBuildingId =
      room?.location_id && room.location_id.length > 0 ? room.location_id : null;
    const name = r.display_name ?? '—';
    return {
      productKey: r.canonical_item_id ?? `name:${name.toLowerCase().trim()}`,
      productName: name,
      itemId: r.id,
      // Never group two unresolved rooms into one fake "none" building. That
      // can let surplus from an unrelated building cover a short row and turn a
      // real buy into a false internal move. A known room gets its own opaque
      // group; a row without even a room FK is isolated by item id.
      buildingId: resolvedBuildingId ?? unresolvedBuildingId(r),
      buildingName: room ? buildingName(room.building) : undefined,
      ...(resolvedBuildingId ? {} : { buildingResolved: false as const }),
      roomId: r.room_id ?? 'none',
      roomName: room?.name ?? 'Unassigned',
      onhand: r.quantity_on_hand ?? 0,
      ...(r.quantity_on_hand === null ? { recordedOnHand: null } : {}),
      ...(r.quantity_on_hand === null ||
      !Number.isFinite(r.quantity_on_hand) ||
      r.quantity_on_hand < 0 ||
      r.urgency_frozen ||
      !r.canonical_item_id ||
      !resolvedBuildingId
        ? { stockNeedsVerification: true as const }
        : {}),
      // Par lives per room as the item's reorder_point; when unset it is 0 —
      // "no target here", excluded from all reorder math (see effectivePar).
      ...parFields(r.reorder_point),
    };
  });
}

export async function loadReorderBoard(sb: Sb, organizationId: string): Promise<ReorderBoard> {
  return buildReorderBoard(await loadProductRoomRecords(sb, organizationId));
}

/**
 * Per-item actionable verdict (restock / move / ok) keyed by inventory_items.id,
 * derived from the SAME records (and the SAME par semantics) as the reorder
 * board, so the Inventory and room surfaces agree with the Buy board: a below-par
 * item reads as a buy or an internal move, never a dead-end "Low" — and a no-par
 * item is 'ok' to the engine everywhere (its pill says "No target").
 * See `buildItemVerdicts`.
 */
export async function loadItemVerdicts(
  sb: Sb,
  organizationId: string,
): Promise<Map<string, ItemVerdict>> {
  return buildItemVerdicts(await loadProductRoomRecords(sb, organizationId));
}
