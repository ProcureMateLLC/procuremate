import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ActiveRecRow } from '@/lib/recommendations/reads';

// Default to "no recs, no threshold" so the price-parsing cases below read
// plainly; the rec cases install their own values with mockResolvedValueOnce,
// which each single loadBuyBoard call consumes and so never leaks between tests.
const { listActiveRecsMock, getMinSavingsPctMock } = vi.hoisted(() => ({
  listActiveRecsMock: vi.fn(() => Promise.resolve([] as ActiveRecRow[])),
  getMinSavingsPctMock: vi.fn(() => Promise.resolve(0)),
}));

vi.mock('@/lib/recommendations/reads', () => ({
  listActiveRecs: listActiveRecsMock,
  getMinSavingsPct: getMinSavingsPctMock,
}));

import { loadBuyBoard } from '../board-load';

/**
 * Minimal Supabase-like stub: every builder method chains, and awaiting it
 * resolves to the rows registered for that table.
 */
function makeSb(rowsByTable: Record<string, unknown[]>) {
  const from = vi.fn((table: string) => {
    const result = { data: rowsByTable[table] ?? [], error: null };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      filter: () => builder,
      then: (onF: (v: unknown) => unknown) => Promise.resolve(result).then(onF),
    };
    return builder;
  });
  return { from } as never;
}

const priceRow = (source: string | null) => ({
  inventory_item_id: 'i1',
  vendor_id: 'v1',
  unit_price: 4,
  shipping: 0,
  pack_size: 1,
  source,
  vendors: { name: 'ShopA' },
});

const itemRow = {
  id: 'i1',
  canonical_item_id: 'c1',
  display_name: 'Nitrile Gloves',
  category: 'ppe',
};

beforeEach(() => vi.clearAllMocks());

describe('loadBuyBoard — vendor_prices.source parsing', () => {
  it('surfaces an engine-written "engine v1: <url>" row as a verified found price', async () => {
    // The engine writes `engine v1: <url>`; a `^https?` prefix test made every
    // such row silently invisible on the board.
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [priceRow('engine v1: https://shopa.example/p')],
      vendors: [],
    });
    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');
    expect(cards[0]!.state).toBe('found');
    expect(cards[0]!.found!.sourceUrl).toBe('https://shopa.example/p');
  });

  it('still accepts a bare URL source', async () => {
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [priceRow('https://shopa.example/p')],
      vendors: [],
    });
    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');
    expect(cards[0]!.found!.sourceUrl).toBe('https://shopa.example/p');
  });

  it('never fabricates a URL for a non-URL sentinel source', async () => {
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [priceRow('engine v1 research')],
      vendors: [],
    });
    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');
    expect(cards[0]!.state).toBe('none');
    expect(cards[0]!.found).toBeNull();
  });
});

/** A vendor_prices row; the defaults are `priceRow`'s, with every field settable. */
const price = (
  over: Partial<{
    inventory_item_id: string | null;
    vendor_id: string;
    unit_price: number | null;
    shipping: number | null;
    pack_size: number | null;
    source: string | null;
    vendors:
      | { name: string; verify_before_ordering?: boolean }
      | { name: string; verify_before_ordering?: boolean }[]
      | null;
  }> = {},
) => ({
  inventory_item_id: 'i1',
  vendor_id: 'v1',
  unit_price: 4,
  shipping: 0,
  pack_size: 1,
  source: 'https://shopa.example/p',
  vendors: { name: 'ShopA' },
  ...over,
});

/** Only the fields the loader and the savings filter actually read. */
const recRow = (over: Partial<ActiveRecRow> = {}): ActiveRecRow =>
  ({
    id: 'r1',
    inventory_item_id: 'i1',
    urgency_level: 'high',
    suggested_landed_cost: 3.5,
    est_annual_savings: 120,
    current_unit_price: 10,
    suggested_unit_price: 8,
    ...over,
  }) as ActiveRecRow;

describe('loadBuyBoard — best verified price per item', () => {
  it('ignores a flagged non-retailer vendor even when it is the cheapest row', async () => {
    // Defense-in-depth vs the sweep's purge: a spam storefront cached mid-sweep
    // must not win on price and become the vendor the customer buys from.
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [
        price({ vendor_id: 'v-spam', unit_price: 1, vendors: { name: 'SpamStore' } }),
        price(),
      ],
      vendors: [{ id: 'v-spam' }],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.found!.vendorName).toBe('ShopA');
    expect(cards[0]!.found!.landedCost).toBe(4);
  });

  it('leaves the item priceless when its only vendor is flagged', async () => {
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [price({ vendor_id: 'v-spam' })],
      vendors: [{ id: 'v-spam' }],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.state).toBe('none');
    expect(cards[0]!.found).toBeNull();
  });

  it('compares pack-amortized landed cost, not the sticker unit price', async () => {
    // BulkCo has the lowest unit price on the board, but its shipping spread
    // over a 2-pack lands at $6/unit — the cheapest thing to actually buy is
    // ShopA at $4. The third row proves an already-cheapest pick is not
    // displaced by a later, dearer one.
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [
        price({
          vendor_id: 'v2',
          unit_price: 3,
          shipping: 6,
          pack_size: 2,
          vendors: { name: 'BulkCo' },
        }),
        price(),
        price({ vendor_id: 'v3', unit_price: 9, vendors: { name: 'PriceyCo' } }),
      ],
      vendors: [],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.found!.vendorName).toBe('ShopA');
    expect(cards[0]!.found!.landedCost).toBe(4);
    expect(cards[0]!.found!.unitPrice).toBe(4);
    expect(cards[0]!.found!.shipping).toBe(0);
  });

  it('reads the vendor name out of a one-element embed array', async () => {
    // PostgREST returns an embedded to-one as an object or a single-element
    // array depending on how it resolves the relationship.
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [price({ vendors: [{ name: 'ArrayCo' }] })],
      vendors: [],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.found!.vendorName).toBe('ArrayCo');
  });

  it('falls back to "Unknown" when the vendor embed is missing', async () => {
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [price({ vendors: null, unit_price: null, shipping: null, pack_size: null })],
      vendors: [],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.found!.vendorName).toBe('Unknown');
    // Null money columns read as 0, never NaN — a NaN would render as a price.
    expect(cards[0]!.found!.unitPrice).toBe(0);
    expect(cards[0]!.found!.landedCost).toBe(0);
  });

  it('skips a price row that is attached to no inventory item', async () => {
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [price({ inventory_item_id: null, unit_price: 1 })],
      vendors: [],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.state).toBe('none');
  });

  it('renders an item with no display name as an em dash', async () => {
    const sb = makeSb({
      inventory_items: [{ ...itemRow, display_name: null }],
      vendor_prices: [],
      vendors: [],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.displayName).toBe('—');
  });

  it('returns an empty board when every read comes back with no rows', async () => {
    // An RLS-filtered or failed select yields `data: null`, not `[]`.
    const nullSb = (() => {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        filter: () => builder,
        then: (onF: (v: unknown) => unknown) =>
          Promise.resolve({ data: null, error: null }).then(onF),
      };
      return { from: () => builder } as never;
    })();

    const { cards, recsById } = await loadBuyBoard(nullSb, 'org-1', 'smart');

    expect(cards).toEqual([]);
    expect(recsById.size).toBe(0);
  });
});

describe('loadBuyBoard — active savings recs', () => {
  it('turns an item with an active rec into a savings card and exposes the full row', async () => {
    const rec = recRow();
    listActiveRecsMock.mockResolvedValueOnce([rec]);
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [price()],
      vendors: [],
    });

    const { cards, recsById } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.state).toBe('savings');
    expect(cards[0]!.recId).toBe('r1');
    expect(cards[0]!.urgency).toBe('high');
    expect(cards[0]!.estAnnualSavings).toBe(120);
    expect(cards[0]!.rec!.suggested_landed_cost).toBe(3.5);
    // The savings card supersedes the found price — one card per product, and
    // the rec is the cheaper action.
    expect(cards[0]!.found).toBeNull();
    // recsById carries the WHOLE row (RecommendationCard renders from it), keyed
    // by rec id, while the board keys by inventory item.
    expect(recsById.get('r1')).toBe(rec);
  });

  it('keys recsById by rec id across items', async () => {
    listActiveRecsMock.mockResolvedValueOnce([
      recRow(),
      recRow({ id: 'r2', inventory_item_id: 'i2', urgency_level: 'low' }),
    ]);
    const sb = makeSb({
      inventory_items: [itemRow, { ...itemRow, id: 'i2', canonical_item_id: 'c2' }],
      vendor_prices: [],
      vendors: [],
    });

    const { cards, recsById } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards.map((c) => c.recId)).toEqual(['r1', 'r2']);
    expect([...recsById.keys()]).toEqual(['r1', 'r2']);
  });

  it('drops a rec whose per-unit savings is under the org threshold', async () => {
    // "Recommend cheaper suppliers when savings exceed 20%": a 10% suggestion
    // must not surface as a savings card, and must not reach recsById either —
    // a card rendered from that map would otherwise show it anyway.
    listActiveRecsMock.mockResolvedValueOnce([
      recRow({ current_unit_price: 10, suggested_unit_price: 9 }),
    ]);
    getMinSavingsPctMock.mockResolvedValueOnce(20);
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [price()],
      vendors: [],
    });

    const { cards, recsById } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.state).toBe('found');
    expect(cards[0]!.recId).toBeNull();
    expect(recsById.size).toBe(0);
  });

  it('keeps a rec sitting exactly on the threshold', async () => {
    listActiveRecsMock.mockResolvedValueOnce([
      recRow({ current_unit_price: 10, suggested_unit_price: 8 }),
    ]);
    getMinSavingsPctMock.mockResolvedValueOnce(20);
    const sb = makeSb({ inventory_items: [itemRow], vendor_prices: [], vendors: [] });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.state).toBe('savings');
  });

  it('keeps a rec whose baseline price is unknown', async () => {
    // No current price means the percentage is uncomputable — suppressing the
    // suggestion would hide a possibly-large saving on an unpriced item.
    listActiveRecsMock.mockResolvedValueOnce([recRow({ current_unit_price: null })]);
    getMinSavingsPctMock.mockResolvedValueOnce(50);
    const sb = makeSb({ inventory_items: [itemRow], vendor_prices: [], vendors: [] });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.state).toBe('savings');
  });
});

describe('loadBuyBoard — sellers that must be verified first', () => {
  // Inventory's "Needs attention" shows this price; it must be the seller
  // Restock's card quotes and adds, not a cheaper one the rail refuses.
  it('prices an item at the cheapest seller the ordering rail accepts', async () => {
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [
        price({
          vendor_id: 'v-amz',
          unit_price: 1,
          vendors: { name: 'Amazon', verify_before_ordering: true },
        }),
        price({ vendor_id: 'v-wm', unit_price: 3, vendors: { name: 'Walmart' } }),
      ],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.found).toMatchObject({ vendorName: 'Walmart', landedCost: 3 });
  });

  it('still prices it when every seller is flagged', async () => {
    const sb = makeSb({
      inventory_items: [itemRow],
      vendor_prices: [
        price({ unit_price: 2, vendors: { name: 'Amazon', verify_before_ordering: true } }),
      ],
    });

    const { cards } = await loadBuyBoard(sb, 'org-1', 'smart');

    expect(cards[0]!.found).toMatchObject({ vendorName: 'Amazon', landedCost: 2 });
  });
});
