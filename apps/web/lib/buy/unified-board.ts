/**
 * Unified Buy board (the "single list" model). The Buy tab is one ordered list of
 * EVERY tracked product — no sections, no collapsed buckets. Each card fuses:
 *
 *   - WHAT to buy — the par-based restock shortfall (`reorder-board.ts`): how far
 *     below par a building is and the room breakdown.
 *   - WHERE to buy — the savings/price card (`board.ts`): the verdict, suggested
 *     vendor, landed cost, savings, and vendor comparison.
 *
 * Both boards key on the canonical product, so we join them per item. Price is no
 * longer a visibility gate — an unpriced item still appears; its card just offers a
 * search to find a vendor. Internal moves live on their own tab (the engine's
 * `rebalances` — same source as the dashboard "Room issues" card).
 *
 * Pure (no Supabase, no env reads) so the ordering is unit-tested without a browser.
 */
import type { BuyCard } from './board';
import type { BuyLine, ReorderBoard } from './reorder-board';
import type { ActiveRecRow } from '@/lib/recommendations/reads';

export type Urgency = 'low' | 'medium' | 'high' | 'critical';

const URGENCY_RANK: Record<Urgency, number> = { low: 1, medium: 2, high: 3, critical: 4 };

/** The "what to buy" half of a fused card — present only when short of par. */
interface RestockContext {
  /** Σ buyQty across the buildings short of par. */
  totalBuyQty: number;
  /** Per-building buy lines (room breakdown + putaway live here). */
  buys: BuyLine[];
  /** Lowest building on-hand among the short buildings; 0 ⇒ a room is empty. */
  worstOnhand: number;
}

export interface UnifiedCard {
  /** The where-to-buy state (savings rec / found price / nothing yet). */
  card: BuyCard;
  /** The what-to-buy shortfall, when the product is below par somewhere. */
  restock: RestockContext | null;
  /** max(rec urgency, restock urgency) — drives the urgency filter and ordering. */
  effectiveUrgency: Urgency;
}

interface UnifiedFeed {
  /** The single ordered list of every product (urgency, then savings, then name). */
  cards: UnifiedCard[];
  totalSavings: number;
  /**
   * Distinct products that need a purchase to get back to par. Equals
   * `summarizeReorderBoard(board).buy` BY CONSTRUCTION (unclaimed engine buys
   * are synthesized into the feed), so Restock can never quote a different
   * total than Home or the Shop tab badge — the PM-430 invariant.
   */
  restockCount: number;
  /** Restock products where some room is completely empty (worstOnhand ≤ 0). */
  stockoutCount: number;
  /** Cards that warrant action (short of par, real savings, or high/critical). */
  actionableCount: number;
}

/**
 * The reorder board keys products as `canonical_item_id` or `name:<lowercased>`,
 * while the buy board keys cards as `canonical_item_id` or `item:<id>`. Reduce a
 * buy card to the reorder board's key so the two join.
 */
export function restockKeyForCard(card: BuyCard): string {
  if (card.canonicalKey.startsWith('item:')) {
    return `name:${card.displayName.toLowerCase().trim()}`;
  }
  return card.canonicalKey;
}

function maxUrgency(a: Urgency, b: Urgency): Urgency {
  return URGENCY_RANK[a] >= URGENCY_RANK[b] ? a : b;
}

function isActionable(u: UnifiedCard): boolean {
  if ((u.restock?.totalBuyQty ?? 0) > 0) return true;
  if ((u.card.estAnnualSavings ?? 0) > 0) return true;
  return u.effectiveUrgency === 'high' || u.effectiveUrgency === 'critical';
}

export function buildUnifiedFeed(input: {
  cards: BuyCard[];
  recsById: Map<string, ActiveRecRow>;
  reorder: ReorderBoard;
  /** 'all' | 'critical' | 'high' | 'medium' | 'low' — undefined/all ⇒ no filter. */
  urgencyFilter?: string;
}): UnifiedFeed {
  // Index the restock shortfalls (buys only — moves live on the Move tab) by reorder
  // key so each card can claim its own.
  const buysByKey = new Map<string, BuyLine[]>();
  for (const b of input.reorder.buys) {
    const list = buysByKey.get(b.productKey);
    if (list) list.push(b);
    else buysByKey.set(b.productKey, [b]);
  }

  // Process savings cards first so the restock shortfall attaches to the richest
  // card (the one that can be ordered), not a duplicate non-canonical sibling.
  const ordered = [...input.cards].sort(
    (a, b) => stateConsumeRank(a.state) - stateConsumeRank(b.state),
  );

  const claimed = new Set<string>();
  const unified: UnifiedCard[] = [];
  for (const card of ordered) {
    let restock: RestockContext | null = null;
    const key = restockKeyForCard(card);
    const buys = buysByKey.get(key);
    if (buys && !claimed.has(key)) {
      claimed.add(key);
      const totalBuyQty = buys.reduce((s, b) => s + b.buyQty, 0);
      // "0 ⇒ a room is empty" — measure the emptiest short room, not the building
      // aggregate, so an out-of-stock room escalates to critical even when a
      // sibling room still has units. Fall back to the building total if a buy
      // line carries no room breakdown.
      const roomOnhands = buys.flatMap((b) => b.rooms.map((r) => r.onhand));
      const worstOnhand = roomOnhands.length
        ? Math.min(...roomOnhands)
        : buys.length
          ? Math.min(...buys.map((b) => b.locOnhand))
          : 0;
      restock = { totalBuyQty, buys, worstOnhand };
    }

    const recUrgency: Urgency = card.state === 'savings' ? card.urgency : 'low';
    let effectiveUrgency = recUrgency;
    if (restock && restock.totalBuyQty > 0) {
      effectiveUrgency = maxUrgency(recUrgency, restock.worstOnhand <= 0 ? 'critical' : 'high');
    }

    unified.push({ card, restock, effectiveUrgency });
  }

  // PM-430: an engine buy whose key joined no buy-board card must still appear —
  // silently dropping it is exactly how Restock's totals drifted from Home's.
  // Synthesize a minimal priceless card (state 'none', same as an unpriced
  // board card) so every screen counts the same products.
  for (const [key, buys] of buysByKey) {
    if (claimed.has(key)) continue;
    claimed.add(key);
    const totalBuyQty = buys.reduce((s, b) => s + b.buyQty, 0);
    const roomOnhands = buys.flatMap((b) => b.rooms.map((r) => r.onhand));
    const worstOnhand = roomOnhands.length
      ? Math.min(...roomOnhands)
      : Math.min(...buys.map((b) => b.locOnhand));
    unified.push({
      card: {
        state: 'none',
        canonicalKey: key,
        itemId: buys[0]!.rooms.find((r) => r.itemId)?.itemId ?? '',
        displayName: buys[0]!.productName,
        category: null,
        locationCount: buys.length,
        urgency: 'low',
        estAnnualSavings: null,
        recId: null,
        rec: null,
        found: null,
      },
      restock: { totalBuyQty, buys, worstOnhand },
      effectiveUrgency: worstOnhand <= 0 ? 'critical' : 'high',
    });
  }

  const filter = input.urgencyFilter && input.urgencyFilter !== 'all' ? input.urgencyFilter : null;
  const visible = filter ? unified.filter((u) => u.effectiveUrgency === filter) : unified;

  // One ordered list: most urgent first, then biggest savings, then name.
  const cards = [...visible].sort((a, b) => {
    const urg = URGENCY_RANK[b.effectiveUrgency] - URGENCY_RANK[a.effectiveUrgency];
    if (urg !== 0) return urg;
    const sav = (b.card.estAnnualSavings ?? 0) - (a.card.estAnnualSavings ?? 0);
    if (sav !== 0) return sav;
    return a.card.displayName.localeCompare(b.card.displayName);
  });

  // Totals are computed from the full (unfiltered) set so the topbar stays stable.
  const totalSavings = unified
    .filter((u) => u.card.state === 'savings')
    .reduce((s, u) => s + (u.card.estAnnualSavings ?? 0), 0);
  // PM-430: published counts use the settled vocabulary only. "Critical" as
  // urgency was a third meaning nobody sanctioned — the numbers a screen may
  // quote are the engine's buy count and the stockout subset, nothing local.
  const restockCards = unified.filter((u) => u.restock != null && u.restock.totalBuyQty > 0);
  const restockCount = restockCards.length;
  const stockoutCount = restockCards.filter((u) => u.restock!.worstOnhand <= 0).length;
  const actionableCount = unified.filter(isActionable).length;

  return { cards, totalSavings, restockCount, stockoutCount, actionableCount };
}

/** Savings → found → none, so the richest card claims a shared restock shortfall. */
function stateConsumeRank(state: BuyCard['state']): number {
  return state === 'savings' ? 0 : state === 'found' ? 1 : 2;
}
