/**
 * "What's running low?" for Argus — derived from the reorder engine, never
 * re-derived from raw rows.
 *
 * This used to be a direct `quantity_on_hand <= reorder_point` query, which meant
 * Argus answered a DIFFERENT question than every other surface in the app:
 *
 *   - it worked per room row, while the engine works per (building × product):
 *     a product short in one room but covered by a sibling room's surplus is a
 *     MOVE, not a shortage, and three rooms of one product are one thing to buy.
 *
 * Par-less rows are NOT low stock (PM-432, superseding the PM-160 assumed-par
 * behavior): an item with no reorder point is unmeasured, so it never appears
 * as a buy/move line. Instead `noTargetRows` reports how many stock rows have
 * no target set, so Argus can say "N items have no target set" honestly rather
 * than calling them low against a threshold nobody chose.
 *
 * So this builder runs the same `buildReorderBoard` over the same
 * `ProductRoomRecord`s the dashboard, Buy board, and Inventory surfaces are all
 * built from.
 *
 * SCOPE OF THE PARITY CLAIM — `summary` is facility-wide and per distinct
 * product, which is exactly the Home dashboard KPI (`summary.buy` === the
 * "Critical — restock now" card). It is deliberately NOT a promise about every
 * surface: Inventory scopes the same summary to the selected building, and the
 * Buy board's Move tab counts rebalance LINES, not products. Those differ
 * legitimately; don't "fix" them into agreement.
 *
 * Pure + Supabase-free; `listLowStock` is the thin IO shell over it.
 */
import {
  buildReorderBoard,
  summarizeReorderBoard,
  type ReorderSummary,
} from '@/lib/buy/reorder-board';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';

/** One room's stance on a product: what's there, what's expected, the gap. */
interface LowStockRoom {
  roomName: string;
  onhand: number;
  par: number;
  short: number;
}

interface LowStockBase {
  productName: string;
  /** The building this line is about; lines are per building × product. */
  buildingName: string | null;
  /** Σ on-hand and Σ par across this building's rooms holding the product. */
  onhand: number;
  par: number;
  /** Per-room breakdown, worst gap first. */
  rooms: LowStockRoom[];
}

/**
 * One actionable line. A discriminated union rather than a flat row because the
 * quantity means different things per verdict — `buyQty` is money, `moveQty` is
 * a free internal shuffle — and a single `short` field handed to an LLM invites
 * summing the two into a meaningless total. Mirrors `ReorderDecision`'s shape.
 *
 * Note the `verdict` here describes the LINE (this product in this building).
 * It is NOT the per-row verdict `search-inventory` returns for a single
 * `inventory_items` row: on a move line the giving room's own verdict is 'ok'.
 */
export type LowStockItem =
  | (LowStockBase & {
      verdict: 'restock';
      /** The neediest short room's `inventory_items.id` — where a correction belongs. */
      itemId: string | null;
      /** Units to purchase to bring the building back to whole. */
      buyQty: number;
    })
  | (LowStockBase & {
      verdict: 'move';
      /**
       * The LARGEST GIVING room's `inventory_items.id` — the source a move-stock
       * card transfers from. When `moves` has more than one entry this room
       * cannot cover the whole shortfall on its own; read `moves` for the rest.
       */
      fromItemId: string | null;
      /** Units to shift between rooms — no purchase needed. */
      moveQty: number;
      /** Who gives, who receives, how many. */
      moves: { from: string; to: string; quantity: number }[];
    });

/** How many lines a single tool result may carry before it is truncated. */
export const LOW_STOCK_ITEM_CAP = 25;

export interface LowStockResult {
  /**
   * Worst-first, buys before moves, capped at LOW_STOCK_ITEM_CAP. One line per
   * building × product — so in a multi-building org this is LONGER than
   * `summary.attention`, which counts distinct products.
   */
  items: LowStockItem[];
  /**
   * buy / move / attention / rooms, facility-wide and counted by DISTINCT
   * PRODUCT. `summary.buy` is exactly the dashboard's "Critical — restock now".
   * Always the true totals, never affected by the item cap.
   */
  summary: ReorderSummary;
  /** Lines that existed before the cap; > items.length means the list was cut. */
  linesTotal: number;
  truncated: boolean;
  /** Per-ROOM stock rows (not products) with a real reorder point, out of stockRowsTotal. */
  stockRowsWithPar: number;
  stockRowsTotal: number;
  /**
   * Per-ROOM stock rows with NO target set (stockRowsTotal − stockRowsWithPar).
   * These rows are unmeasured and deliberately EXCLUDED from `items` and the
   * summary (PM-432) — Argus reports them as "N items have no target set", never
   * as critical/low.
   */
  noTargetRows: number;
}

/** Worst gap first, then by name so ordering is stable across identical gaps. */
function byShortDesc(a: LowStockRoom, b: LowStockRoom): number {
  return b.short - a.short || a.roomName.localeCompare(b.roomName);
}

export function buildLowStock(records: ProductRoomRecord[]): LowStockResult {
  const board = buildReorderBoard(records);

  const items: LowStockItem[] = [];

  // ── Restocks: the building is net short, so this is money. Worst first, which
  // is already how buildReorderBoard sorts its buys. ────────────────────────
  for (const buy of board.buys) {
    const rooms = buy.rooms
      .map((r) => ({ roomName: r.roomName, onhand: r.onhand, par: r.par, short: r.short }))
      .sort(byShortDesc);
    // Ground on the room with the largest gap — where a correction belongs. The
    // itemId rides along on the shortfall, so unassigned rows (which all share
    // the sentinel roomId 'none') can't be confused for one another.
    const neediest = [...buy.rooms].sort(byShortDesc)[0];

    items.push({
      verdict: 'restock',
      itemId: neediest?.itemId ?? null,
      productName: buy.productName,
      buildingName: buy.buildingName,
      onhand: buy.locOnhand,
      par: buy.locPar,
      buyQty: buy.buyQty,
      rooms,
    });
  }

  // ── Moves: the building is whole, so the fix is free. Never a purchase line. ──
  const moveLines = board.rebalances.map((line): Extract<LowStockItem, { verdict: 'move' }> => {
    const rooms = line.rooms
      .map((r) => ({ roomName: r.roomName, onhand: r.onhand, par: r.par, short: r.short }))
      .sort(byShortDesc);
    // The biggest single giver, which is the source a one-click transfer uses.
    // planRebalance already emits moves largest-giver-first.
    const largestGiver = [...line.moves].sort((a, b) => b.quantity - a.quantity)[0];

    return {
      verdict: 'move',
      fromItemId: largestGiver?.fromItemId ?? null,
      productName: line.productName,
      buildingName: line.buildingName,
      onhand: line.rooms.reduce((sum, r) => sum + r.onhand, 0),
      par: line.rooms.reduce((sum, r) => sum + r.par, 0),
      moveQty: line.moves.reduce((sum, m) => sum + m.quantity, 0),
      rooms,
      moves: line.moves.map((m) => ({
        from: m.fromRoomName,
        to: m.toRoomName,
        quantity: m.quantity,
      })),
    };
  });
  moveLines.sort((a, b) => b.moveQty - a.moveQty || a.productName.localeCompare(b.productName));
  items.push(...moveLines);

  // Cap the payload so a large org's line list isn't serialized verbatim into
  // the model's context (lib/chat/loop.ts). The summary counts stay exact so
  // the headline number is never truncated.
  const linesTotal = items.length;

  const stockRowsWithPar = records.filter((r) => r.parExplicit).length;
  return {
    items: items.slice(0, LOW_STOCK_ITEM_CAP),
    summary: summarizeReorderBoard(board, null),
    linesTotal,
    truncated: linesTotal > LOW_STOCK_ITEM_CAP,
    stockRowsWithPar,
    stockRowsTotal: records.length,
    noTargetRows: records.length - stockRowsWithPar,
  };
}
