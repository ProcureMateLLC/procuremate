import type { OptimizationMode } from '@/lib/buy-agent/modes';
import { pickBestRec } from '@/lib/recommendations/canonical';
import { quotesBefore } from './offer-summary';

export interface BoardItem {
  id: string;
  canonicalItemId: string | null;
  displayName: string;
  category: string | null;
}

export interface BoardRec {
  id: string;
  inventory_item_id: string;
  urgency_level: 'low' | 'medium' | 'high' | 'critical';
  suggested_landed_cost: number;
  est_annual_savings: number | null;
}

export interface BoardPrice {
  vendorName: string;
  unitPrice: number;
  shipping: number;
  packSize: number;
  sourceUrl: string | null;
  /** Pack-amortized landed cost per unit (see landedUnitCost). */
  landedCost: number;
  /** The seller is flagged "verify before ordering" (see `quotesBefore`). */
  verifyBeforeOrdering?: boolean;
}

/** `quotesBefore` for board prices: an accepted seller first, then the cheaper. */
export function priceQuotesBefore(a: BoardPrice, b: BoardPrice): boolean {
  return quotesBefore(
    { cost: a.landedCost, flagged: a.verifyBeforeOrdering === true },
    { cost: b.landedCost, flagged: b.verifyBeforeOrdering === true },
  );
}

type BuyCardState = 'savings' | 'found' | 'none';

export interface BuyCard {
  state: BuyCardState;
  canonicalKey: string;
  itemId: string;
  displayName: string;
  category: string | null;
  locationCount: number;
  urgency: BoardRec['urgency_level'];
  estAnnualSavings: number | null;
  recId: string | null;
  rec: BoardRec | null;
  found: {
    vendorName: string;
    unitPrice: number;
    shipping: number;
    /** Pack-amortized landed cost per unit — what the UI should display. */
    landedCost: number;
    sourceUrl: string | null;
  } | null;
}

const keyFor = (it: BoardItem): string => it.canonicalItemId ?? `item:${it.id}`;

export function buildBuyBoard(input: {
  items: BoardItem[];
  recsByItemId: Map<string, BoardRec>;
  /** Best VERIFIED price per item (http source + retailer) — drives `found`. */
  pricesByItemId: Map<string, BoardPrice>;
  mode: OptimizationMode;
}): BuyCard[] {
  const groups = new Map<string, BoardItem[]>();
  for (const it of input.items) {
    const k = keyFor(it);
    const list = groups.get(k) ?? [];
    list.push(it);
    groups.set(k, list);
  }

  const cards: BuyCard[] = [];
  for (const [canonicalKey, members] of groups) {
    const recs = members
      .map((m) => input.recsByItemId.get(m.id))
      .filter((r): r is BoardRec => r != null);
    const prices = members
      .map((m) => ({ m, p: input.pricesByItemId.get(m.id) }))
      .filter((x): x is { m: BoardItem; p: BoardPrice } => x.p != null);

    const head = members[0]!;
    const base = {
      canonicalKey,
      displayName: head.displayName,
      category: head.category,
      locationCount: members.length,
    };

    if (recs.length > 0) {
      const best = pickBestRec(recs, input.mode);
      cards.push({
        ...base,
        state: 'savings',
        itemId: best.inventory_item_id,
        urgency: best.urgency_level,
        estAnnualSavings: best.est_annual_savings,
        recId: best.id,
        rec: best,
        found: null,
      });
    } else if (prices.length > 0) {
      const cheapest = prices.reduce((a, b) => (priceQuotesBefore(b.p, a.p) ? b : a));
      cards.push({
        ...base,
        state: 'found',
        itemId: cheapest.m.id,
        urgency: 'low',
        estAnnualSavings: null,
        recId: null,
        rec: null,
        found: {
          vendorName: cheapest.p.vendorName,
          unitPrice: cheapest.p.unitPrice,
          shipping: cheapest.p.shipping,
          landedCost: cheapest.p.landedCost,
          sourceUrl: cheapest.p.sourceUrl,
        },
      });
    } else {
      cards.push({
        ...base,
        state: 'none',
        itemId: head.id,
        urgency: 'low',
        estAnnualSavings: null,
        recId: null,
        rec: null,
        found: null,
      });
    }
  }
  return cards;
}
