import type { BuyCard } from '@/lib/buy/board';
import type { ReorderBoard } from '@/lib/buy/reorder-board';
import { restockKeyForCard } from '@/lib/buy/unified-board';
import { moveTargetFor } from '@/lib/buy/issue-links';

/** The best verified price on file for a product — what a buy row is about to spend. */
export interface AttentionOffer {
  vendorName: string;
  /** Pack-amortized landed cost per unit — the number the Buy board displays. */
  landedCost: number;
}

interface AttentionRowBase {
  key: string;
  productName: string;
  buildingName: string | null;
  detail: string;
  actionLabel: string;
  href: string;
}

export interface AttentionBuyRow extends AttentionRowBase {
  action: 'buy';
  buyQty: number;
  /** Best offer on file, or null when nothing has been priced yet. */
  offer: AttentionOffer | null;
}

export interface AttentionMoveRow extends AttentionRowBase {
  action: 'move';
  fromRoomName: string;
  toRoomName: string;
  /**
   * Everything needed to execute the move in place. Null when the giving room's
   * record is unknown — then the row can only link out, as it always did.
   */
  transfer: { fromItemId: string; toRoomId: string; quantity: number } | null;
}

export type InventoryAttentionRow = AttentionBuyRow | AttentionMoveRow;

/**
 * Rooms-first Inventory attention rows, derived only from the canonical reorder
 * board. Buys lead because the building is genuinely net short; moves follow as
 * the free fix. No status thresholds are reimplemented here.
 *
 * Every row carries what it takes to FINISH the job, not just to look at it: a
 * move carries the transfer it would execute, a buy carries the offer it would
 * spend. A row that can only navigate is the dead end the product principles
 * forbid.
 */
export function buildInventoryAttention(
  board: ReorderBoard,
  restockEnabled: boolean,
  /** Best price per product key, when the caller has the buy board loaded. */
  offers?: ReadonlyMap<string, AttentionOffer>,
): InventoryAttentionRow[] {
  const buys: AttentionBuyRow[] = board.buys.map((line) => {
    const shortRooms = line.rooms.filter((room) => room.short > 0);
    const neediest = [...shortRooms].sort(
      (a, b) => b.short - a.short || a.roomName.localeCompare(b.roomName),
    )[0];
    return {
      key: `buy:${line.buildingId}:${line.productKey}`,
      productName: line.productName,
      buildingName: line.buildingName,
      detail: `Buy ${line.buyQty} to cover ${shortRooms.length} ${shortRooms.length === 1 ? 'room' : 'rooms'}`,
      action: 'buy' as const,
      buyQty: line.buyQty,
      offer: offers?.get(line.productKey) ?? null,
      // The click opens Restock filtered to this product, and `cart=` adds it
      // to the cart at the store its card quotes (a seller the ordering rail
      // accepts, else one to buy at the store), with the cart open to review.
      // With no store yet it opens Compare stores instead and adds nothing. The
      // store can still be changed there before anything is ordered. The
      // low-stock notice uses the same link.
      actionLabel: restockEnabled ? 'See options' : 'See item',
      href: restockEnabled
        ? `/buy?q=${encodeURIComponent(line.productName)}&cart=${encodeURIComponent(line.productKey)}`
        : neediest?.itemId
          ? `/inventory/${neediest.itemId}`
          : '/inventory?view=all',
    };
  });

  const moves = board.rebalances
    .map((line): AttentionMoveRow | null => {
      const move = line.moves[0];
      if (!move) return null;
      return {
        key: `move:${line.buildingId}:${line.productKey}`,
        productName: line.productName,
        buildingName: line.buildingName,
        detail: `Move ${move.quantity} from ${move.fromRoomName} to ${move.toRoomName}`,
        action: 'move' as const,
        fromRoomName: move.fromRoomName,
        toRoomName: move.toRoomName,
        // The engine only knows the giving room's record on the Buy/Move path;
        // without it there is no row to debit, so the button must not appear.
        transfer: move.fromItemId
          ? { fromItemId: move.fromItemId, toRoomId: move.toRoomId, quantity: move.quantity }
          : null,
        actionLabel: 'Move it',
        href: moveTargetFor({
          restockEnabled,
          buildingId: line.buildingId,
          productKey: line.productKey,
          roomId: move.toRoomId,
        }),
      };
    })
    .filter((row): row is AttentionMoveRow => row !== null)
    .sort((a, b) => a.productName.localeCompare(b.productName));

  return [...buys, ...moves];
}

/**
 * Best-price lookup for the attention list, keyed the way the reorder board
 * keys products.
 *
 * The buy board and the reorder board key the same product differently
 * (`item:<id>` vs `name:<lowercased>`), so the join goes through the buy
 * board's own reducer rather than a second copy of that rule here.
 */
export function offersFromBuyCards(cards: BuyCard[]): Map<string, AttentionOffer> {
  const offers = new Map<string, AttentionOffer>();
  for (const card of cards) {
    if (!card.found) continue;
    offers.set(restockKeyForCard(card), {
      vendorName: card.found.vendorName,
      landedCost: card.found.landedCost,
    });
  }
  return offers;
}
