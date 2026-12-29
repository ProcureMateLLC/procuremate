/**
 * "Your usuals" — what a room actually gets, offered as tap targets (PM-340).
 *
 * The whole bet is that asking has to cost less than typing a WhatsApp message.
 * A search box does not: it asks you to remember the product's name and spell it.
 * So the room's own history is the screen — the handful of things it really gets,
 * each already carrying the quantity it usually gets. Tap, send, done.
 *
 * The quantity comes from `suggestMoveQuantity`, unchanged: the mode not the
 * mean, and silence rather than a bad guess. This only decides *which* products
 * are worth offering and in what order.
 *
 * Search still exists for everything else. It is the fallback, not the road.
 *
 * Pure + Supabase-free.
 */

import {
  suggestMoveQuantity,
  type PastTransfer,
  type QuantitySuggestion,
} from '@/lib/inventory/suggest-move-quantity';

/** One past move into a room, plus the name a person would recognise. */
export interface RoomHistoryEntry extends PastTransfer {
  productName: string;
}

export interface UsualItem {
  productKey: string;
  productName: string;
  /** What this room usually gets. Null when the history can't stand behind a number. */
  suggested: QuantitySuggestion | null;
}

/**
 * How many chips to offer. Past a handful you have rebuilt the search box you
 * were trying to avoid, and the scanning cost is back.
 */
export const USUALS_LIMIT = 6;

/**
 * What this room is worth offering, most-moved first.
 *
 * A product whose entire history is stale is dropped rather than offered with no
 * quantity: `suggestMoveQuantity` returning null means the facility has not done
 * this lately, and a chip we cannot pre-fill is just a worse search result.
 */
export function buildUsuals(
  history: RoomHistoryEntry[],
  roomId: string,
  opts: { now?: Date } = {},
): UsualItem[] {
  const byProduct = new Map<string, { name: string; count: number; latest: number }>();

  for (const h of history) {
    if (h.toRoomId !== roomId) continue;
    if (h.quantity <= 0) continue;
    const at = Date.parse(h.at);
    const existing = byProduct.get(h.productKey);
    if (existing) {
      existing.count += 1;
      existing.latest = Math.max(existing.latest, at);
    } else {
      byProduct.set(h.productKey, { name: h.productName, count: 1, latest: at });
    }
  }

  return (
    [...byProduct.entries()]
      .map(([productKey, meta]) => ({
        productKey,
        productName: meta.name,
        count: meta.count,
        latest: meta.latest,
        suggested: suggestMoveQuantity(history, { productKey, toRoomId: roomId }, opts),
      }))
      // Nothing recent to go on means the room has moved on from it.
      .filter((u) => u.suggested !== null)
      .sort((a, b) => b.count - a.count || b.latest - a.latest)
      .slice(0, USUALS_LIMIT)
      .map(({ productKey, productName, suggested }) => ({ productKey, productName, suggested }))
  );
}
