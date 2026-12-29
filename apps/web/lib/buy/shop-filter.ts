import type { UnifiedCard } from '@/lib/buy/unified-board';

/**
 * The Restock chip vocabulary — settled words only (PM-430).
 *
 * `all` / `critical` / `reorder` are facets over the ENGINE's facts: `reorder`
 * is every product needing a purchase (the same set the Shop tab badge and
 * Home count), and `critical` is its out-of-stock subset (a room is at zero).
 * The old urgency-based chips published a third meaning of "critical" that
 * PM-251 never sanctioned, and a "Low" chip that counted savings-rec urgency
 * as item health. `again` and `deals` are different SOURCES of cards rather
 * than filters over the same feed, which is why they are separated below — a
 * filter predicate cannot express "things you have bought before" or "things
 * you do not stock at all".
 */
export type ShopFilter = 'all' | 'critical' | 'reorder' | 'again' | 'deals';

/** The facets that narrow the tracked-stock feed. */
const URGENCY_FILTERS = ['all', 'critical', 'reorder'] as const;
export type UrgencyFilter = (typeof URGENCY_FILTERS)[number];

/** The chips that swap the feed for a different set of cards entirely. */
const FEED_FILTERS = ['again', 'deals'] as const;
type FeedFilter = (typeof FEED_FILTERS)[number];

export const SHOP_FILTERS: ShopFilter[] = [...URGENCY_FILTERS, ...FEED_FILTERS];

export function isFeedFilter(filter: ShopFilter): filter is FeedFilter {
  return (FEED_FILTERS as readonly string[]).includes(filter);
}

/**
 * The chips are facets, not a partition: `critical` (out of stock somewhere)
 * is a subset of `reorder` (anything short of par), so a card can match both.
 */
export function matchesFilter(card: UnifiedCard, filter: UrgencyFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'critical':
      return isBelowPar(card) && (card.restock?.worstOnhand ?? 1) <= 0;
    case 'reorder':
      return isBelowPar(card);
  }
}

export function isBelowPar(card: UnifiedCard): boolean {
  return (card.restock?.totalBuyQty ?? 0) > 0;
}

/**
 * Is this card already work?
 *
 * The rule that keeps Deals honest: **Deals never shows anything already on
 * the restock queue.** If an item is urgent it belongs in the queue with its
 * price; Deals is only for things that are not already on the to-do list —
 * that is what makes it browsing rather than a second queue, and it is what
 * went wrong with the old deals row that repeated the same items three times.
 * Work = short of par, or a savings rec urgent enough (medium and up) that the
 * queue is already presenting it — the same set the pre-PM-430 urgency chips
 * covered, so Deals' contents do not change with the chip renames.
 */
export function isAlreadyQueued(card: UnifiedCard): boolean {
  return isBelowPar(card) || card.effectiveUrgency !== 'low';
}
