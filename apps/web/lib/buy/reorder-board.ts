/**
 * The restock/reorder board (Location System v2 §3.3). Distinct from the savings
 * board (vendor switches): this answers "what must I actually buy?" under the
 * rebalance-before-buy rule.
 *
 *   - A product is a BUY only when its building is net short (Σ room on-hand <
 *     Σ room par). The buy quantity restores the building to whole, and a putaway
 *     plan suggests how to spread the delivered units across the short rooms.
 *   - A product whose shortage is fully coverable by a sibling room's surplus is a
 *     REBALANCE (an internal move), never a purchase line — "why not a move" made
 *     concrete.
 *
 * Pure over the engine's decisions so it is unit-tested without Supabase.
 */
import {
  decideAllReorders,
  planCrossBuildingSourcing,
  type ProductRoomRecord,
  type RebalanceMove,
  type RoomBreakdown,
  type TransferSource,
} from '@/lib/inventory/reorder-engine';

interface RoomShortfall {
  /** The room's id — the destination for a one-click cross-building move. */
  roomId: string;
  roomName: string;
  /**
   * This room's `inventory_items.id`. Carried through from the engine record so
   * callers can ground an action on the exact row without re-joining by roomId —
   * unassigned stock all shares the sentinel roomId 'none', so that re-join
   * silently picks the wrong row.
   */
  itemId?: string;
  onhand: number;
  par: number;
  short: number;
}

export interface BuyLine {
  productKey: string;
  productName: string;
  buildingId: string;
  buildingName: string | null;
  locOnhand: number;
  locPar: number;
  /** Buy the building back to whole: locPar − locOnhand. */
  buyQty: number;
  /** Per-room shortfall, the breakdown shown on the card. */
  rooms: RoomShortfall[];
  /** Suggested split of the delivered units across the short rooms. */
  putaway: { roomName: string; qty: number }[];
  /** Rooms in other buildings that could cover (some of) this buy via a move. */
  sources: TransferSource[];
  /** min(buyQty, Σ source.available) — "move this much, then buy the rest". */
  coverableByMove: number;
}

export interface RebalanceLine {
  productKey: string;
  productName: string;
  buildingId: string;
  buildingName: string | null;
  moves: RebalanceMove[];
  /**
   * Every room holding this product in the building, with its live count and
   * short/surplus — so a surface can render the location context
   * ("Break Room (0) · Storage Closet (12)") behind the suggested move.
   */
  rooms: RoomBreakdown[];
}

export interface ReorderBoard {
  buys: BuyLine[];
  rebalances: RebalanceLine[];
}

/**
 * Spread `buyQty` delivered units across the short rooms, largest shortfall first,
 * each capped at its own shortfall. When the buy can't cover every short room (some
 * shortage is meant to be met by internal surplus), the largest gaps are filled
 * first — a sensible default the buyer can override.
 */
export function planPutaway(
  rooms: { roomName: string; short: number }[],
  buyQty: number,
): { roomName: string; qty: number }[] {
  const shorts = rooms
    .filter((r) => r.short > 0)
    .sort((a, b) => b.short - a.short || a.roomName.localeCompare(b.roomName));
  let remaining = buyQty;
  const plan: { roomName: string; qty: number }[] = [];
  for (const r of shorts) {
    if (remaining <= 0) break;
    const qty = Math.min(r.short, remaining);
    if (qty > 0) {
      plan.push({ roomName: r.roomName, qty });
      remaining -= qty;
    }
  }
  return plan;
}

/** Split the engine's per-(building, product) decisions into buys vs rebalances. */
export function buildReorderBoard(records: ProductRoomRecord[]): ReorderBoard {
  const decisions = decideAllReorders(records);
  const buys: BuyLine[] = [];
  const rebalances: RebalanceLine[] = [];

  // Cross-building sources are evaluated once over the full record set, keyed by
  // (building, product) so each buy line can claim its own.
  const buyNeeds = decisions
    .filter((d) => d.decision.action === 'buy')
    .map((d) => ({
      buildingId: d.buildingId,
      productKey: d.productKey,
      buyQty: d.decision.action === 'buy' ? d.decision.buyQty : 0,
    }));
  const sourcing = planCrossBuildingSourcing(records, buyNeeds);

  for (const d of decisions) {
    const dec = d.decision;
    if (dec.action === 'buy') {
      const rooms: RoomShortfall[] = dec.rooms.map((r) => ({
        roomId: r.roomId,
        roomName: r.roomName,
        itemId: r.itemId,
        onhand: r.onhand,
        par: r.par,
        short: r.short,
      }));
      const cross = sourcing.get(`${d.buildingId} ${d.productKey}`);
      buys.push({
        productKey: d.productKey,
        productName: d.productName,
        buildingId: d.buildingId,
        buildingName: d.buildingName ?? null,
        locOnhand: dec.locOnhand,
        locPar: dec.locPar,
        buyQty: dec.buyQty,
        rooms,
        putaway: planPutaway(rooms, dec.buyQty),
        sources: cross?.sources ?? [],
        coverableByMove: cross?.coverableByMove ?? 0,
      });
    } else if (dec.action === 'move') {
      rebalances.push({
        productKey: d.productKey,
        productName: d.productName,
        buildingId: d.buildingId,
        buildingName: d.buildingName ?? null,
        moves: dec.moves,
        rooms: dec.rooms,
      });
    }
  }

  // Worst (largest) shortfall first on the buy board.
  buys.sort((a, b) => b.buyQty - a.buyQty || a.productName.localeCompare(b.productName));
  return { buys, rebalances };
}

/**
 * A facility-wide (or building-scoped) summary of what the board says needs action.
 * Every count is derived from the SAME `buys` / `rebalances` the dashboard cards and
 * the Buy board render, so the headline numbers can never contradict the cards
 * (PM-251) and a non-zero `attention` total always implies a non-empty buy/move
 * board (PM-252) — a low item is never a dead-end.
 *
 * Counts are by DISTINCT canonical product (a product short in two buildings is one
 * thing "to buy"), matching the per-product lists the Inventory and dashboard
 * surfaces show. A product needing both a buy and a move counts once, as a buy
 * (restock priority).
 */
export interface ReorderSummary {
  /** Distinct products that must be purchased (their building is net short). */
  buy: number;
  /** Distinct products fixable by an internal move (none of which also need a buy). */
  move: number;
  /** `buy + move` — the single "needs attention" total every header uses. */
  attention: number;
  /** Distinct rooms sitting below their own par across every buy + move line. */
  rooms: number;
}

const inBuilding = (buildingId: string | null | undefined) =>
  function <T extends { buildingId: string }>(line: T): boolean {
    return !buildingId || line.buildingId === buildingId;
  };

export function summarizeReorderBoard(
  board: ReorderBoard,
  buildingId?: string | null,
): ReorderSummary {
  const scope = inBuilding(buildingId);
  const buys = board.buys.filter(scope);
  const rebalances = board.rebalances.filter(scope);

  const buyKeys = new Set(buys.map((b) => b.productKey));
  const moveKeys = new Set<string>();
  for (const r of rebalances) if (!buyKeys.has(r.productKey)) moveKeys.add(r.productKey);

  const shortRooms = new Set<string>();
  for (const b of buys) for (const room of b.rooms) if (room.short > 0) shortRooms.add(room.roomId);
  for (const r of rebalances)
    for (const room of r.rooms) if (room.short > 0) shortRooms.add(room.roomId);

  return {
    buy: buyKeys.size,
    move: moveKeys.size,
    attention: buyKeys.size + moveKeys.size,
    rooms: shortRooms.size,
  };
}

/**
 * The set of canonical product keys the board flags for action (buy OR move),
 * optionally scoped to one building. Drives the Inventory "Low stock" tab + count so
 * the rows shown match the headline number derived from `summarizeReorderBoard`.
 */
export function attentionProductKeys(board: ReorderBoard, buildingId?: string | null): Set<string> {
  const scope = inBuilding(buildingId);
  const keys = new Set<string>();
  for (const b of board.buys.filter(scope)) keys.add(b.productKey);
  for (const r of board.rebalances.filter(scope)) keys.add(r.productKey);
  return keys;
}
