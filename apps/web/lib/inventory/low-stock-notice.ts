import type { BuyLine, ReorderBoard } from '@/lib/buy/reorder-board';

/**
 * The live low-stock notice: "<Item> is running low in <Building>", one tap from a
 * cart line. Pure and Supabase-free; `refreshLowStockNotice` (lib/notifications/
 * write.ts) loads the board, picks each person's link and writes the rows.
 *
 * Derived only from the reorder engine's BUY lines, the same lines the Buy board
 * shows, so the bell can never say "low" for something the board calls fine. A
 * product a sibling room can cover is a move, not a purchase: it stays on Buy ›
 * Move and never raises this notice.
 */

/** Where an owner or manager with Restock lands when several products are short. */
export const LOW_STOCK_RESTOCK_LIST_HREF = '/buy?filter=reorder';
/** Where everyone else lands when several products are short: Inventory's Low tab. */
export const LOW_STOCK_ITEM_LIST_HREF = '/inventory?view=list&tab=low';

const NAME_LIMIT = 60;
const TITLE_LIMIT = 200;
const CONTEXT_NAMES = 3;

export interface LowStockProduct {
  productKey: string;
  productName: string;
  /** Every building the engine says to buy for, named ones in board order. */
  buildingNames: string[];
  /** How many buildings the engine says to buy for, named or not. */
  buildingCount: number;
  /** Units to buy across those buildings. */
  buyQty: number;
  /** On hand and target summed over those buildings: what the email table shows. */
  onHand: number;
  target: number;
  /** The neediest short room's record, for a link that opens the item itself. */
  itemId: string | null;
}

export interface LowStockNotice {
  /** Distinct product keys the engine says to buy, sorted: the "what is short" set. */
  productKeys: string[];
  products: LowStockProduct[];
  title: string;
  /** The first few names when several products are short; null for one. */
  context: string | null;
  /** For owners and managers who can use Restock: the cart line, or the list. */
  restockHref: string;
  /** For everyone else: the item, or Inventory's Low tab. Cart writes refuse them. */
  itemHref: string;
}

function clip(value: string, limit: number): string {
  const text = value.trim().replace(/\s+/g, ' ');
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

/** The short room with the biggest gap; its record is the item link's target. */
function neediestItemId(lines: readonly BuyLine[]): string | null {
  let best: { itemId: string; short: number; roomName: string } | null = null;
  for (const line of lines) {
    for (const room of line.rooms) {
      if (room.short <= 0 || !room.itemId) continue;
      if (
        !best ||
        room.short > best.short ||
        (room.short === best.short && room.roomName.localeCompare(best.roomName) < 0)
      ) {
        best = { itemId: room.itemId, short: room.short, roomName: room.roomName };
      }
    }
  }
  return best?.itemId ?? null;
}

function whereLabel(buildingNames: readonly string[], buildingCount: number): string {
  if (buildingCount > 1) return ` in ${buildingCount} buildings`;
  const only = buildingNames[0];
  return only ? ` in ${clip(only, NAME_LIMIT)}` : '';
}

function contextLine(products: readonly LowStockProduct[]): string | null {
  if (products.length < 2) return null;
  const names = products.slice(0, CONTEXT_NAMES).map((p) => clip(p.productName, NAME_LIMIT));
  const rest = products.length - names.length;
  if (rest > 0) return `${names.join(', ')} and ${rest} more`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The notice for the board as it is now, or null when nothing needs buying (then
 * the writer clears every row). Products are ordered by name so the words and the
 * links do not shuffle between refreshes.
 */
export function buildLowStockNotice(board: ReorderBoard): LowStockNotice | null {
  const byProduct = new Map<string, BuyLine[]>();
  for (const line of board.buys) {
    if (line.buyQty <= 0) continue;
    const lines = byProduct.get(line.productKey) ?? [];
    lines.push(line);
    byProduct.set(line.productKey, lines);
  }
  if (byProduct.size === 0) return null;

  const products: LowStockProduct[] = [...byProduct.entries()]
    .map(([productKey, lines]) => ({
      productKey,
      productName: lines[0]!.productName,
      buildingNames: lines
        .map((line) => line.buildingName?.trim() ?? '')
        .filter((name) => name.length > 0),
      buildingCount: new Set(lines.map((line) => line.buildingId)).size,
      buyQty: lines.reduce((sum, line) => sum + line.buyQty, 0),
      onHand: lines.reduce((sum, line) => sum + line.locOnhand, 0),
      target: lines.reduce((sum, line) => sum + line.locPar, 0),
      itemId: neediestItemId(lines),
    }))
    .sort(
      (a, b) =>
        a.productName.localeCompare(b.productName) || a.productKey.localeCompare(b.productKey),
    );

  return {
    productKeys: products.map((p) => p.productKey).sort(),
    products,
    title: lowStockHeadline(products),
    context: contextLine(products),
    ...lowStockLinks(products),
  };
}

/**
 * The sentence for a set of short products: the bell row's title, and the email's
 * subject for the products that just went short.
 */
export function lowStockHeadline(products: readonly LowStockProduct[]): string {
  const only = products.length === 1 ? products[0]! : null;
  if (!only) return `${products.length} items are running low`;
  return clip(
    `${clip(only.productName, NAME_LIMIT)} is running low${whereLabel(only.buildingNames, only.buildingCount)}`,
    TITLE_LIMIT,
  );
}

/**
 * Both links for a set of short products. One product: Restock filtered to it, put
 * in the cart on arrival (restock-shop's `cart` deep link, the same link
 * Inventory's buy row uses), or its neediest room's item. Several: the lists.
 */
export function lowStockLinks(products: readonly LowStockProduct[]): {
  restockHref: string;
  itemHref: string;
} {
  const only = products.length === 1 ? products[0]! : null;
  return {
    restockHref: only
      ? `/buy?q=${encodeURIComponent(only.productName)}&cart=${encodeURIComponent(only.productKey)}`
      : LOW_STOCK_RESTOCK_LIST_HREF,
    itemHref: only?.itemId ? `/inventory/${only.itemId}` : LOW_STOCK_ITEM_LIST_HREF,
  };
}

/** The link one person gets: the cart for those who can use it, the item otherwise. */
export function lowStockHrefFor(
  links: { restockHref: string; itemHref: string },
  canRestock: boolean,
): string {
  return canRestock ? links.restockHref : links.itemHref;
}

/**
 * The alert level a new item starts with: half its first count, rounded up, at least 1.
 * "Tell me when fewer than N are left" is the item's target (`reorder_point`): the
 * engine calls a room short when it holds fewer than its target.
 */
export function suggestedAlertLevel(firstCount: number): number {
  if (!Number.isFinite(firstCount) || firstCount <= 0) return 1;
  return Math.max(1, Math.ceil(firstCount / 2));
}
