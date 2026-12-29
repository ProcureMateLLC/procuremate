import type { UnifiedCard } from '@/lib/buy/unified-board';
import type { PriceMetrics } from '@/lib/buy-agent/price-metrics';
import { isAlreadyQueued } from '@/lib/buy/shop-filter';
import { describePriceDate } from '@/lib/pricing/price-freshness';

/**
 * The Deals board: which prices actually moved, and what is worth a look.
 *
 * Three groups, each of which has to STATE its reason. The hero's single
 * aggregate savings figure said money was on the table without saying where;
 * this says which item, and why now.
 *
 * Pure. `deals-load.ts` does the reads.
 */
type DealGroupKey = 'lowest' | 'good' | 'consider';

export interface DealItem {
  /** The product key — `canonical_item_id`, or the buy board's `item:<id>`. */
  productKey: string;
  displayName: string;
  /** Plain-language justification. Never a bare percentage with no anchor. */
  reason: string;
  /** Current landed unit cost, when we have one. */
  currentPrice: number | null;
  /**
   * When that price was found ("Price from 3 days ago", "Price from Aug 24"),
   * worked out on the server so no client render makes a date. Null when the
   * price has no date (and for a not-stocked suggestion).
   */
  priceDateLabel: string | null;
  /** The card to render, for tracked products. Null for a not-stocked suggestion. */
  card: UnifiedCard | null;
}

interface DealGroup {
  key: DealGroupKey;
  title: string;
  /** Why this group exists, in the board's own voice. */
  blurb: string;
  items: DealItem[];
}

export interface DealsBoard {
  groups: DealGroup[];
  /** Total items across every group — drives the chip count. */
  count: number;
}

export interface DealCandidate {
  card: UnifiedCard;
  productKey: string;
  metrics: PriceMetrics | null;
}

/** A product the org does NOT stock, with a stated reason to consider it. */
interface ConsiderCandidate {
  productKey: string;
  displayName: string;
  reason: string;
  currentPrice: number | null;
}

const money = (n: number): string => `$${n.toFixed(2).replace(/\.00$/, '')}`;

/**
 * Within this fraction of the lowest we have ever recorded still counts as a
 * record. Prices wobble by a cent between quotes and "lowest since February"
 * should not turn into "ordinary" because a rounding difference beat it by 0.3%.
 */
const RECORD_TOLERANCE = 0.01;

/** Below the running average by at least this much to be worth calling out. */
const GOOD_MARGIN = 0.05;

function monthYear(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function buildDealsBoard(input: {
  candidates: DealCandidate[];
  consider: ConsiderCandidate[];
  /** Observation date of the previous record low, for "lowest since …". */
  previousLowAt?: Map<string, string | null>;
  /** The clock, as ISO — dates each deal's price. */
  now: string;
}): DealsBoard {
  const lowest: DealItem[] = [];
  const good: DealItem[] = [];

  for (const candidate of input.candidates) {
    // THE rule: Deals is only for things that are not already work. An urgent
    // item belongs in the queue with its price, not in a browsing surface.
    if (isAlreadyQueued(candidate.card)) continue;

    const m = candidate.metrics;
    if (m?.current == null) continue;

    const displayName = candidate.card.card.displayName;
    // An old price can still be a deal, but it is never passed off as today's:
    // every row says when its price is from.
    const priceDateLabel =
      m.currentObservedAt === null ? null : describePriceDate(m.currentObservedAt, input.now);

    if (m.low !== null && m.current <= m.low * (1 + RECORD_TOLERANCE)) {
      // A single observation is not a record — it is the only thing we know.
      if (m.sampleSize < 2) continue;
      const since = monthYear(input.previousLowAt?.get(candidate.productKey) ?? null);
      const usually = m.average !== null ? `You usually pay ${money(m.average)}` : null;
      lowest.push({
        productKey: candidate.productKey,
        displayName,
        reason: [usually, since ? `lowest since ${since}` : 'the lowest we have recorded']
          .filter(Boolean)
          .join(', '),
        currentPrice: m.current,
        priceDateLabel,
        card: candidate.card,
      });
      continue;
    }

    if (m.average !== null && m.current <= m.average * (1 - GOOD_MARGIN)) {
      const pct = Math.round(((m.average - m.current) / m.average) * 100);
      good.push({
        productKey: candidate.productKey,
        displayName,
        // Honest about being ordinary-good rather than manufacturing urgency.
        reason: `${pct}% below your average of ${money(m.average)} — a good price, not a record`,
        currentPrice: m.current,
        priceDateLabel,
        card: candidate.card,
      });
    }
  }

  const byPrice = (a: DealItem, b: DealItem) =>
    (b.currentPrice ?? 0) - (a.currentPrice ?? 0) || a.displayName.localeCompare(b.displayName);
  lowest.sort(byPrice);
  good.sort(byPrice);

  const consider: DealItem[] = input.consider.map((c) => ({
    productKey: c.productKey,
    displayName: c.displayName,
    reason: c.reason,
    currentPrice: c.currentPrice,
    priceDateLabel: null,
    card: null,
  }));

  const groups: DealGroup[] = (
    [
      {
        key: 'lowest' as const,
        title: "Lowest price we've seen",
        blurb: 'Below anything you have paid before.',
        items: lowest,
      },
      {
        key: 'good' as const,
        title: 'Good price right now',
        blurb: 'Below your running average, but not a record.',
        items: good,
      },
      {
        key: 'consider' as const,
        title: 'Worth considering',
        blurb: 'Relevant to your rooms, and not something you already track.',
        items: consider,
      },
    ] satisfies DealGroup[]
  ).filter((group) => group.items.length > 0);

  return { groups, count: groups.reduce((sum, g) => sum + g.items.length, 0) };
}
