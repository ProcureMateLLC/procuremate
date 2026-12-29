/**
 * PM-167 (Layer 2): collapse the inventory list to one entry per item.
 *
 * The list previously rendered one row per `inventory_items` row, so the same
 * product showed up multiple times — once per room it's stocked in (and, before
 * the Layer-3 backfill, once per pre-existing duplicate). This groups those rows
 * by canonical item, sums the quantity, and reports the per-room breakdown so the
 * UI can show a single row with a rooms dropdown (the "option 1" refinement).
 *
 * Pure and presentation-agnostic: it takes the minimal shape it needs and keeps
 * every other field on the caller's representative row. Null-canonical ("help
 * me") items are never merged — there's no reliable identity to merge them on —
 * so each stays its own group keyed by its row id.
 */

import { deriveItemStatus } from '@/lib/inventory/status';

export interface Aggregatable {
  id: string;
  canonicalItemId: string | null;
  quantity: number;
  locationId: string | null;
  locationName: string | null;
}

export interface RoomSlice {
  locationId: string | null;
  locationName: string | null;
  /** Summed quantity for this item in this room (merges same-room dupes). */
  quantity: number;
  /** The underlying inventory_items ids contributing to this room slice. */
  itemIds: string[];
}

export interface ItemAggregate<T extends Aggregatable> {
  key: string;
  /** Representative row id (the first member) — drives the row link + single-room actions. */
  primaryId: string;
  /** The first member row, for carrying through descriptive fields (name, icon, …). */
  representative: T;
  memberIds: string[];
  totalQuantity: number;
  /** One slice per distinct room the item is stocked in, in first-seen order. */
  rooms: RoomSlice[];
  /** Distinct room count — `> 1` is the signal to render the rooms dropdown. */
  roomCount: number;
}

const keyFor = (r: Aggregatable): string => r.canonicalItemId ?? `item:${r.id}`;

export interface SeverityCountRow {
  canonicalItemId: string | null;
  quantity: number;
  /** Raw per-room par (reorder_point); null/0 means "no par set here". */
  reorderPoint: number | null;
}

export interface ItemSeverityCounts {
  /** Distinct items (canonical groups + each uncanonicalized row). */
  tracked: number;
  /** Items at/below half par on their facility-wide total (ItemStatus 'running_low'). */
  critical: number;
  /** Items below par but above half the target on their total (ItemStatus 'getting_low'). */
  low: number;
}

/**
 * THE definition of "critical / low items" for headline stats. Counts a product
 * by its TOTAL across rooms — merge a canonical item (sum quantity, sum par),
 * derive its status on the totals, and tally — exactly as the Inventory list's
 * cross-location view does. This is why a room that's low while the facility
 * holds plenty is NOT critical here (it's a move): the only honest facility-wide
 * "critical" count is the aggregate one.
 *
 * Uncanonicalized ("help me") rows have no merge identity and are never below
 * par, so each adds one to `tracked` only. A group with no reorder point set
 * anywhere derives `no_target` (PM-432) and likewise counts toward `tracked`
 * only — unmeasured is never critical or low. The Home dashboard and the
 * Inventory stat both call this so their counts can never disagree.
 */
export function countItemSeverity(rows: SeverityCountRow[]): ItemSeverityCounts {
  const groups = new Map<string, { quantity: number; parSum: number; hasPar: boolean }>();
  let helpMe = 0;
  for (const r of rows) {
    if (!r.canonicalItemId) {
      helpMe += 1;
      continue;
    }
    const g = groups.get(r.canonicalItemId);
    if (g) {
      g.quantity += r.quantity;
      if (r.reorderPoint != null) {
        g.parSum += r.reorderPoint;
        g.hasPar = true;
      }
    } else {
      groups.set(r.canonicalItemId, {
        quantity: r.quantity,
        parSum: r.reorderPoint ?? 0,
        hasPar: r.reorderPoint != null,
      });
    }
  }

  let critical = 0;
  let low = 0;
  for (const g of groups.values()) {
    const { status } = deriveItemStatus({
      quantity_on_hand: g.quantity,
      reorder_point: g.hasPar ? g.parSum : null,
    });
    if (status === 'running_low') critical += 1;
    else if (status === 'getting_low') low += 1;
  }
  return { tracked: groups.size + helpMe, critical, low };
}

export function aggregateByItem<T extends Aggregatable>(rows: T[]): ItemAggregate<T>[] {
  const groups = new Map<string, ItemAggregate<T>>();

  for (const r of rows) {
    const key = keyFor(r);
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        primaryId: r.id,
        representative: r,
        memberIds: [],
        totalQuantity: 0,
        rooms: [],
        roomCount: 0,
      };
      groups.set(key, g);
    }
    g.memberIds.push(r.id);
    g.totalQuantity += r.quantity;

    // Group room slices by locationId so a same-room duplicate (two rows, one
    // room) collapses into a single room entry with the summed quantity.
    const slice = g.rooms.find((s) => s.locationId === r.locationId);
    if (slice) {
      slice.quantity += r.quantity;
      slice.itemIds.push(r.id);
    } else {
      g.rooms.push({
        locationId: r.locationId,
        locationName: r.locationName,
        quantity: r.quantity,
        itemIds: [r.id],
      });
    }
  }

  for (const g of groups.values()) g.roomCount = g.rooms.length;
  return [...groups.values()];
}
