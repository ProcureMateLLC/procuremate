/**
 * The reorder engine — rebalance before buy (Location System v2 §2).
 *
 * This is the whole thesis in one pure function. Par is defined per room per item;
 * the location-level par is the SUM of its rooms' pars (never stored separately).
 * For a product within one location (building):
 *
 *   - a BUY fires only when the location is net short — total on-hand across its
 *     rooms is below the summed par. You buy the location back to whole
 *     (par − on-hand), and the buyer decides how to split it across rooms.
 *   - if the location is still whole (≥ par) but a room is short while a sibling
 *     room has surplus, propose a MOVE (rebalance) instead of a buy.
 *   - otherwise everything is at/above par: OK.
 *
 * Key invariant: when the location is NOT short (locOnhand ≥ locPar), the total
 * sibling surplus always covers the total shortage, because
 *   Σ surplus − Σ short = Σ(onhand − par) = locOnhand − locPar ≥ 0.
 * So a proposed rebalance can always fully cover the short rooms.
 *
 * A room with par ≤ 0 has NO TARGET (PM-432): it is unmeasured, so it takes no
 * part in the reorder math at all — never short, never surplus (its stock is not
 * "spare", so it can't be drained by a move), and its on-hand doesn't count
 * toward the location's wholeness. Every sum above runs over measured rooms
 * (par > 0) only, which is what keeps the invariant intact.
 *
 * Pure + Supabase-free so it is trivially unit-testable; callers (Buy board, Mate,
 * the inventory nudges) feed it room stock and render the decision.
 */

/** One room's stock of a product: current count and that room's own par. */
export interface RoomStock {
  roomId: string;
  roomName: string;
  onhand: number;
  par: number;
  /** inventory_items.id of this room's record — the source id for a one-click move.
   * Present when the caller passes ProductRoomRecords (the Buy/Move path). */
  itemId?: string;
}

/** A room with its short/surplus derived (both floored at zero). A room with no
 * target (par ≤ 0) is unmeasured: both are 0 — its stock is never "spare". */
export interface RoomBreakdown extends RoomStock {
  /** How far below its own par this room is (0 when at/above par or unmeasured). */
  short: number;
  /** How far above its own par this room is — offered only down to its own par.
   * Always 0 for an unmeasured (par ≤ 0) room. */
  surplus: number;
}

/** A proposed internal move from a surplus room to a short room. */
export interface RebalanceMove {
  fromRoomId: string;
  fromRoomName: string;
  /** inventory_items.id of the giving room's record — the source for executing the
   * transfer (POST /api/inventory/[fromItemId]/transfer). */
  fromItemId?: string;
  toRoomId: string;
  toRoomName: string;
  quantity: number;
}

interface DecisionBase {
  productKey: string;
  /** Σ on-hand across this location's MEASURED rooms (par > 0) — unmeasured
   * no-target rooms don't count toward wholeness (PM-432). */
  locOnhand: number;
  /** Σ room par for this product in this location (the computed location par). */
  locPar: number;
  rooms: RoomBreakdown[];
}

export type ReorderDecision =
  | (DecisionBase & { action: 'ok' })
  | (DecisionBase & { action: 'buy'; buyQty: number })
  | (DecisionBase & { action: 'move'; moves: RebalanceMove[] });

function withShortSurplus(rooms: RoomStock[]): RoomBreakdown[] {
  return rooms.map((r) => ({
    ...r,
    short: Math.max(0, r.par - r.onhand),
    // Unmeasured (par ≤ 0) stock is not surplus — without the guard a par-0
    // room's ENTIRE stock would read as spare and be drained by a move (PM-432).
    surplus: r.par > 0 ? Math.max(0, r.onhand - r.par) : 0,
  }));
}

/** True when the room has a target to measure against (par > 0). */
function isMeasured(r: RoomStock): boolean {
  return r.par > 0;
}

/**
 * Plan the moves that bring every short room up to its own par by pulling from the
 * highest-surplus sibling first. Only valid when total surplus ≥ total short (which
 * the engine guarantees before calling this). Rooms are not mutated.
 */
export function planRebalance(rooms: RoomBreakdown[]): RebalanceMove[] {
  // Remaining capacity to give (surplus) and to receive (short), highest first.
  const givers = rooms
    .filter((r) => r.surplus > 0)
    .map((r) => ({ ...r, give: r.surplus }))
    .sort((a, b) => b.give - a.give || a.roomName.localeCompare(b.roomName));
  const takers = rooms
    .filter((r) => r.short > 0)
    .map((r) => ({ ...r, need: r.short }))
    .sort((a, b) => b.need - a.need || a.roomName.localeCompare(b.roomName));

  const moves: RebalanceMove[] = [];
  let gi = 0;
  for (const taker of takers) {
    while (taker.need > 0 && gi < givers.length) {
      const giver = givers[gi];
      if (!giver) break;
      if (giver.give <= 0) {
        gi += 1;
        continue;
      }
      const qty = Math.min(taker.need, giver.give);
      moves.push({
        fromRoomId: giver.roomId,
        fromRoomName: giver.roomName,
        fromItemId: giver.itemId,
        toRoomId: taker.roomId,
        toRoomName: taker.roomName,
        quantity: qty,
      });
      taker.need -= qty;
      giver.give -= qty;
      if (giver.give <= 0) gi += 1;
    }
  }
  return moves;
}

/**
 * Decide buy vs move vs ok for one product within one location. `rooms` are the
 * per-room records of THIS product in THIS location (caller groups by building).
 */
export function decideReorder(productKey: string, rooms: RoomStock[]): ReorderDecision {
  const breakdown = withShortSurplus(rooms);
  // Location totals run over MEASURED rooms only: an unmeasured (no-target)
  // room's stock can't make the location "whole" — we don't know how much of it
  // that room itself needs — just as it can't be short (PM-432).
  const measured = breakdown.filter(isMeasured);
  const locOnhand = measured.reduce((s, r) => s + r.onhand, 0);
  const locPar = measured.reduce((s, r) => s + r.par, 0);
  const base: DecisionBase = { productKey, locOnhand, locPar, rooms: breakdown };

  // Net short → buy the location back to whole. The buyer splits it across rooms.
  if (locOnhand < locPar) {
    return { ...base, action: 'buy', buyQty: locPar - locOnhand };
  }

  // Whole, but a room may be short while a sibling has surplus → propose a move.
  const anyShort = breakdown.some((r) => r.short > 0);
  if (anyShort) {
    const moves = planRebalance(breakdown);
    if (moves.length > 0) return { ...base, action: 'move', moves };
  }
  return { ...base, action: 'ok' };
}

/** Count of rooms below their own par — drives "across N rooms" copy. */
export function shortRoomCount(d: ReorderDecision): number {
  return d.rooms.filter((r) => r.short > 0).length;
}

/** A room-scoped record of a product, tagged with the building it lives in. */
export interface ProductRoomRecord extends RoomStock {
  /** Read-side qualification only; does not change the engine's target or transfer policy. */
  stockNeedsVerification?: true;
  /** Preserve missing recorded stock beside the legacy engine's numeric input. */
  recordedOnHand?: number | null;
  /** canonical_item_id, or a normalized name for uncanonicalized items. */
  productKey: string;
  productName: string;
  /** This room's inventory_items.id — the `from_item_id` for a one-click move. */
  itemId: string;
  /** The building (location tier) this room belongs to. */
  buildingId: string;
  buildingName?: string;
  /**
   * False only when the loader could not resolve a real room → building
   * identity. Undefined is intentionally the backwards-compatible default and
   * means resolved. Unresolved records still participate in their isolated
   * local buy decision, but can never be cross-building transfer targets or
   * sources.
   */
  buildingResolved?: false;
  /**
   * Whether `par` is a real configured reorder point. When false, `par` is the
   * 0 "no target" sentinel and the engine treats the room as unmeasured (never
   * short, never a surplus donor — PM-432). Surfaces that EXPLAIN the numbers
   * use this to say "no target set" instead of implying the user chose 0.
   *
   * Required, not optional: an absent value reads as "unset", so omitting it
   * would make a surface tell the user their pars are unset when they are not.
   * Build it with `parFields` (lib/buy/reorder-board-load.ts) so it can never
   * disagree with `par`.
   */
  parExplicit: boolean;
}

/**
 * A room in ANOTHER building offered as a transfer source for a short building's
 * buy. `available` is the units this room contributes toward its building's NET
 * surplus (never more than the building has to spare), so a move can't create a
 * new shortage somewhere else.
 */
export interface TransferSource {
  fromBuildingId: string;
  fromBuildingName: string | null;
  fromRoomId: string;
  fromRoomName: string;
  /** inventory_items.id of the source room's record for this product. */
  fromItemId: string;
  available: number;
}

/** Cross-building sources for one (building, product) buy, plus how much they cover. */
export interface CrossBuildingSourcing {
  sources: TransferSource[];
  /** min(buyQty, Σ available) — the "move this much, then buy the rest" figure. */
  coverableByMove: number;
}

/** A net-short buy that may be partly covered by surplus in other buildings. */
export interface BuyNeed {
  buildingId: string;
  productKey: string;
  buyQty: number;
}

/**
 * For each net-short buy, find rooms in OTHER buildings that can cover (some of) it.
 * A candidate building offers only its NET surplus for the product
 * (Σ on-hand − Σ par, when positive), attributed to its over-par rooms highest
 * first — so we never pull from a building that is itself short for the item. The
 * within-building rebalance (decideReorder's 'move') still handles same-building
 * surplus; this is purely the cross-building layer that precedes a purchase.
 */
export function planCrossBuildingSourcing(
  records: ProductRoomRecord[],
  buys: BuyNeed[],
): Map<string, CrossBuildingSourcing> {
  // Group records by (building, product) so we can measure each building's stance.
  const byBuildingProduct = new Map<string, ProductRoomRecord[]>();
  for (const rec of records) {
    const key = `${rec.buildingId} ${rec.productKey}`;
    const list = byBuildingProduct.get(key);
    if (list) list.push(rec);
    else byBuildingProduct.set(key, [rec]);
  }

  // Index building groups by product so a short building can scan its peers.
  const buildingsByProduct = new Map<
    string,
    { buildingId: string; rooms: ProductRoomRecord[] }[]
  >();
  for (const rooms of byBuildingProduct.values()) {
    const first = rooms[0];
    if (!first) continue;
    const list = buildingsByProduct.get(first.productKey) ?? [];
    list.push({ buildingId: first.buildingId, rooms });
    buildingsByProduct.set(first.productKey, list);
  }

  const out = new Map<string, CrossBuildingSourcing>();
  for (const need of buys) {
    const targetRooms = byBuildingProduct.get(`${need.buildingId} ${need.productKey}`);
    if (targetRooms?.some((room) => room.buildingResolved === false)) {
      out.set(`${need.buildingId} ${need.productKey}`, {
        sources: [],
        coverableByMove: 0,
      });
      continue;
    }

    const peers = buildingsByProduct.get(need.productKey) ?? [];
    const sources: TransferSource[] = [];

    for (const peer of peers) {
      if (peer.buildingId === need.buildingId) continue;
      if (peer.rooms.some((room) => room.buildingResolved === false)) continue;
      // Only measured rooms contribute: an unmeasured (no-target) room's stock
      // is not net surplus and can't be offered as a cross-building source.
      const measured = peer.rooms.filter(isMeasured);
      const netSurplus = measured.reduce((s, r) => s + (r.onhand - r.par), 0);
      if (netSurplus <= 0) continue;

      // Attribute the building's net surplus to its over-par rooms, biggest first.
      let remaining = netSurplus;
      const overPar = measured
        .filter((r) => r.onhand > r.par)
        .sort(
          (a, b) => b.onhand - b.par - (a.onhand - a.par) || a.roomName.localeCompare(b.roomName),
        );
      for (const room of overPar) {
        if (remaining <= 0) break;
        const give = Math.min(room.onhand - room.par, remaining);
        if (give <= 0) continue;
        sources.push({
          fromBuildingId: room.buildingId,
          fromBuildingName: room.buildingName ?? null,
          fromRoomId: room.roomId,
          fromRoomName: room.roomName,
          fromItemId: room.itemId,
          available: give,
        });
        remaining -= give;
      }
    }

    sources.sort(
      (a, b) =>
        b.available - a.available ||
        (a.fromBuildingName ?? '').localeCompare(b.fromBuildingName ?? '') ||
        a.fromRoomName.localeCompare(b.fromRoomName),
    );
    const totalAvailable = sources.reduce((s, x) => s + x.available, 0);
    out.set(`${need.buildingId} ${need.productKey}`, {
      sources,
      coverableByMove: Math.min(need.buyQty, totalAvailable),
    });
  }
  return out;
}

/** A room-scoped item's actionable verdict, consistent with the Buy board. */
export type ItemVerdict = 'restock' | 'move' | 'ok';

/**
 * Per-item actionable verdict, derived from the SAME rebalance-before-buy rule the
 * Buy board and dashboard use, keyed by inventory_items.id. This is what lets the
 * Inventory and Locations views agree with the Buy board: a below-par item is
 * never a dead-end "Low" — it is either a 'restock' (the building is net short, so
 * the only fix is to purchase) or a 'move' (the building is whole and a sibling
 * room's surplus covers it, so it's an internal transfer). Rooms at/above par —
 * and the surplus rooms that give in a move — are 'ok'.
 *
 * Pure + Supabase-free. Grouping mirrors `decideReorder` (per building × product),
 * so the verdict can never drift from the board's buy/move/ok decision.
 */
export function buildItemVerdicts(records: ProductRoomRecord[]): Map<string, ItemVerdict> {
  const groups = new Map<string, ProductRoomRecord[]>();
  for (const rec of records) {
    const key = `${rec.buildingId} ${rec.productKey}`;
    const list = groups.get(key);
    if (list) list.push(rec);
    else groups.set(key, [rec]);
  }

  const out = new Map<string, ItemVerdict>();
  for (const group of groups.values()) {
    // Mirror decideReorder: only measured rooms (par > 0) count toward the
    // building's wholeness — unmeasured no-target stock is neither cover nor need.
    const measured = group.filter(isMeasured);
    const locOnhand = measured.reduce((s, r) => s + r.onhand, 0);
    const locPar = measured.reduce((s, r) => s + r.par, 0);
    // Net short → every short room is a purchase. Whole → a short room is coverable
    // by a sibling's surplus (engine invariant: Σsurplus ≥ Σshort when whole).
    const buildingShort = locOnhand < locPar;
    for (const r of group) {
      const short = r.par > 0 && r.onhand < r.par;
      out.set(r.itemId, !short ? 'ok' : buildingShort ? 'restock' : 'move');
    }
  }
  return out;
}

/**
 * Roll several per-room verdicts into one for a surface that shows a single row
 * across rooms (the Inventory list's cross-location aggregate). Priority is
 * restock > move > ok: if any underlying room must be purchased the combined
 * action is a buy; otherwise a transfer covers it; otherwise it's fine. An empty
 * set is 'ok'.
 */
export function combineVerdicts(verdicts: ItemVerdict[]): ItemVerdict {
  if (verdicts.includes('restock')) return 'restock';
  if (verdicts.includes('move')) return 'move';
  return 'ok';
}

export interface LocationProductDecision {
  buildingId: string;
  buildingName?: string;
  productKey: string;
  productName: string;
  decision: ReorderDecision;
}

/**
 * Fan a flat list of room-scoped product records out into one decision per
 * (building, product): rebalance before buy is evaluated within a building only,
 * because surplus is never pulled across buildings. Surfaces (Buy, Mate, the
 * inventory nudges) call this and then filter to the action they care about.
 */
export function decideAllReorders(records: ProductRoomRecord[]): LocationProductDecision[] {
  const groups = new Map<string, ProductRoomRecord[]>();
  for (const rec of records) {
    const key = `${rec.buildingId}\u0000${rec.productKey}`;
    const list = groups.get(key);
    if (list) list.push(rec);
    else groups.set(key, [rec]);
  }
  const out: LocationProductDecision[] = [];
  for (const list of groups.values()) {
    const first = list[0];
    if (!first) continue;
    out.push({
      buildingId: first.buildingId,
      buildingName: first.buildingName,
      productKey: first.productKey,
      productName: first.productName,
      decision: decideReorder(first.productKey, list),
    });
  }
  return out;
}

/**
 * Mate's plain-language framing of a decision (Location System v2 §2). Buy and
 * move read very differently on purpose — the product IS this one rule made legible.
 */
export function phraseDecision(
  d: ReorderDecision,
  productName: string,
  locationName?: string,
): string {
  const where = locationName ?? 'This location';
  if (d.action === 'buy') {
    const gap = d.locPar - d.locOnhand;
    const n = shortRoomCount(d);
    const rooms = n === 1 ? '1 room' : `${n} rooms`;
    return `${where} is ${gap} below its target level across ${rooms} with no internal surplus. Ordering ${d.buyQty} ${productName}.`;
  }
  if (d.action === 'move') {
    const first = d.moves[0];
    if (first) {
      const giver = d.rooms.find((r) => r.roomId === first.fromRoomId);
      const spare = giver?.surplus ?? first.quantity;
      const extra =
        d.moves.length > 1
          ? ` (+${d.moves.length - 1} more move${d.moves.length > 2 ? 's' : ''})`
          : '';
      return `Not buying ${productName}. You have ${spare} spare in ${first.fromRoomName}. Move ${first.quantity} to ${first.toRoomName}.${extra}`;
    }
  }
  return `${productName} is at its target level across all rooms in ${where.toLowerCase()}.`;
}
