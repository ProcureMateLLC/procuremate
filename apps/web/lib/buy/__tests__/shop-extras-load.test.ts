import { describe, it, expect, vi, beforeEach } from 'vitest';
import { loadShopExtras } from '../shop-extras-load';

/**
 * Every `.eq()` / `.is()` the loader applied, per table, during the last call. A
 * chaining stub that swallows its arguments cannot tell a scoped read from an
 * unscoped one, so they are recorded here and asserted in "tenant scoping".
 */
const filterLog: Record<string, [op: string, column: string, value: unknown][]> = {};

beforeEach(() => {
  for (const table of Object.keys(filterLog)) delete filterLog[table];
});

/**
 * Minimal Supabase-like stub: every builder method chains, and awaiting it
 * resolves to the result registered for that table. Both reads run in one
 * `Promise.all`, so each table gets its own `{data,error}` — that is what lets a
 * single failing read be tested in isolation.
 */
function makeSb(resultsByTable: Record<string, { data: unknown[] | null; error: unknown }>) {
  const from = vi.fn((table: string) => {
    const result = resultsByTable[table] ?? { data: [], error: null };
    const applied = (filterLog[table] ??= []);
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        applied.push(['eq', column, value]);
        return builder;
      },
      is: (column: string, value: unknown) => {
        applied.push(['is', column, value]);
        return builder;
      },
      not: (column: string, op: string, value: unknown) => {
        applied.push([`not.${op}`, column, value]);
        return builder;
      },
      then: (onF: (v: unknown) => unknown) => Promise.resolve(result).then(onF),
    };
    return builder;
  });
  return { from } as never;
}

interface ItemRow {
  id: string;
  canonical_item_id: string | null;
  quantity_on_hand: number | null;
  reorder_point: number | null;
}

interface PriceRow {
  inventory_item_id: string | null;
  vendor_id: string | null;
  unit_price: number | null;
  shipping: number | null;
  pack_size: number | null;
  source: string | null;
  image_url?: string | null;
  vendors:
    | { name: string | null; verify_before_ordering?: boolean }
    | { name: string | null; verify_before_ordering?: boolean }[]
    | null;
}

/** One per-room stock row; quantities default to a plain, measurable shelf. */
const item = (over: Partial<ItemRow> & Pick<ItemRow, 'id'>): ItemRow => ({
  canonical_item_id: null,
  quantity_on_hand: 0,
  reorder_point: 0,
  ...over,
});

/** One current vendor price; $1/unit sold singly with free shipping. */
const price = (over: Partial<PriceRow>): PriceRow => ({
  inventory_item_id: 'i1',
  vendor_id: 'v1',
  unit_price: 1,
  shipping: 0,
  pack_size: 1,
  source: null,
  vendors: { name: 'ShopA' },
  ...over,
});

const load = (items: ItemRow[], prices: PriceRow[] = []) =>
  loadShopExtras(
    makeSb({
      inventory_items: { data: items, error: null },
      vendor_prices: { data: prices, error: null },
    }),
    'org-1',
  );

describe('loadShopExtras — canonical key derivation', () => {
  it('keys on canonical_item_id, falling back to `item:<id>` for an unmerged row', async () => {
    // The fallback is what keeps a product that was never merged across rooms
    // from colliding with every other unmerged product under one null key.
    const extras = await load([
      item({ id: 'i1', canonical_item_id: 'c1', quantity_on_hand: 4 }),
      item({ id: 'i2', canonical_item_id: null, quantity_on_hand: 9 }),
    ]);
    expect([...extras.keys()]).toEqual(['c1', 'item:i2']);
    expect(extras.get('c1')!.onHand).toBe(4);
    expect(extras.get('item:i2')!.onHand).toBe(9);
  });
});

describe('loadShopExtras — stock aggregation', () => {
  it('sums on-hand and par across every room holding the same product', async () => {
    const extras = await load([
      item({ id: 'i1', canonical_item_id: 'c1', quantity_on_hand: 5, reorder_point: 2 }),
      item({ id: 'i2', canonical_item_id: 'c1', quantity_on_hand: 7, reorder_point: 3 }),
      item({ id: 'i3', canonical_item_id: 'c1', quantity_on_hand: 3, reorder_point: 4 }),
    ]);
    expect(extras.size).toBe(1);
    expect(extras.get('c1')).toMatchObject({ onHand: 15, par: 9 });
  });

  it('treats a null quantity or a par-less room as 0, not as a hole in the sum', async () => {
    // PM-432: an unset reorder_point is "no target", which adds nothing to the
    // building's par — it must not poison the whole rollup with NaN.
    const extras = await load([
      item({ id: 'i1', canonical_item_id: 'c1', quantity_on_hand: null, reorder_point: null }),
      item({ id: 'i2', canonical_item_id: 'c1', quantity_on_hand: 6, reorder_point: 2 }),
    ]);
    expect(extras.get('c1')).toMatchObject({ onHand: 6, par: 2 });
  });

  it('gives a product with no priced offer a card with no vendors', async () => {
    const extras = await load([item({ id: 'i1', canonical_item_id: 'c1', quantity_on_hand: 2 })]);
    expect(extras.get('c1')).toMatchObject({
      onHand: 2,
      hasVendors: false,
      storeCount: 0,
      bestVendor: null,
      bestUrl: null,
    });
  });
});

describe('loadShopExtras — offer joining', () => {
  it('joins a price on one room’s item row to the whole canonical product', async () => {
    // Offers key on the item, cards key on the canonical product: a price
    // researched against the second room still belongs to the one card.
    const extras = await load(
      [
        item({ id: 'i1', canonical_item_id: 'c1', quantity_on_hand: 1 }),
        item({ id: 'i2', canonical_item_id: 'c1', quantity_on_hand: 1 }),
      ],
      [
        price({ inventory_item_id: 'i1', vendor_id: 'v1', unit_price: 3 }),
        price({
          inventory_item_id: 'i2',
          vendor_id: 'v2',
          unit_price: 2,
          vendors: { name: 'ShopB' },
        }),
      ],
    );
    expect(extras.size).toBe(1);
    expect(extras.get('c1')).toMatchObject({ storeCount: 2, min: 2, bestVendor: 'ShopB' });
  });

  it('amortizes shipping over the pack and carries the pack onto the card', async () => {
    // $2.50/unit + $6 shipping across a 3-pack = $4.50/unit landed, $13.50 a pack.
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1' })],
      [price({ unit_price: 2.5, shipping: 6, pack_size: 3 })],
    );
    expect(extras.get('c1')).toMatchObject({ min: 4.5, bestPackSize: 3, bestPackPrice: 13.5 });
  });

  it('falls back to a free single unit when price, shipping and pack are all null', async () => {
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1' })],
      [price({ unit_price: null, shipping: null, pack_size: null })],
    );
    expect(extras.get('c1')).toMatchObject({
      hasVendors: true,
      min: 0,
      bestPackSize: 1,
      bestPackPrice: 0,
    });
  });
});

describe('loadShopExtras — vendor name shapes', () => {
  it('reads the name whether the join arrives as an array or a single object', async () => {
    // PostgREST returns an embedded to-one join as an object here and as an
    // array elsewhere; both have to yield the same store name.
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1' }), item({ id: 'i2', canonical_item_id: 'c2' })],
      [
        price({ inventory_item_id: 'i1', unit_price: 5, vendors: [{ name: 'Costco' }] }),
        price({ inventory_item_id: 'i2', unit_price: 5, vendors: { name: 'Staples' } }),
      ],
    );
    expect(extras.get('c1')!.bestVendor).toBe('Costco');
    expect(extras.get('c2')!.bestVendor).toBe('Staples');
  });

  it('labels a missing, empty or nameless vendor join "Unknown"', async () => {
    const extras = await load(
      [
        item({ id: 'i1', canonical_item_id: 'c1' }),
        item({ id: 'i2', canonical_item_id: 'c2' }),
        item({ id: 'i3', canonical_item_id: 'c3' }),
      ],
      [
        price({ inventory_item_id: 'i1', vendors: null }),
        price({ inventory_item_id: 'i2', vendors: [] }),
        price({ inventory_item_id: 'i3', vendors: { name: null } }),
      ],
    );
    expect(extras.get('c1')!.bestVendor).toBe('Unknown');
    expect(extras.get('c2')!.bestVendor).toBe('Unknown');
    expect(extras.get('c3')!.bestVendor).toBe('Unknown');
  });

  it('gives vendor-less rows one synthetic id per product, so they count as one store', async () => {
    // Without a vendor_id there is nothing to dedup on; `v:<key>` deliberately
    // collapses them rather than inflating the store count with anonymous rows.
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1' })],
      [price({ vendor_id: null, unit_price: 4 }), price({ vendor_id: null, unit_price: 2 })],
    );
    expect(extras.get('c1')).toMatchObject({ storeCount: 1, min: 2, bestVendorId: 'v:c1' });
  });
});

describe('loadShopExtras — price rows that cannot be placed', () => {
  it('skips a price row with no inventory_item_id', async () => {
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1', quantity_on_hand: 3 })],
      [price({ inventory_item_id: null })],
    );
    expect(extras.get('c1')).toMatchObject({ onHand: 3, hasVendors: false, storeCount: 0 });
  });

  it('skips a price for an unknown item instead of inventing a card for it', async () => {
    // The item read is org-scoped and excludes removed rows, so a price whose
    // item is not in it belongs to stock this org can no longer see.
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1' })],
      [price({ inventory_item_id: 'i-gone', vendor_id: 'v9' })],
    );
    expect(extras.size).toBe(1);
    expect(extras.get('c1')!.hasVendors).toBe(false);
  });
});

describe('loadShopExtras — retailer photo (PM-520)', () => {
  it('carries the saved listing photo to the card', async () => {
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1' })],
      [price({ image_url: 'https://target.scene7.com/is/image/Target/GUEST_abc' })],
    );
    expect(extras.get('c1')!.bestImageUrl).toBe(
      'https://target.scene7.com/is/image/Target/GUEST_abc',
    );
  });

  it('drops a stored value that is not a safe web address', async () => {
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1' })],
      [price({ image_url: 'javascript:alert(1)' })],
    );
    expect(extras.get('c1')!.bestImageUrl).toBeNull();
  });

  it('falls back to the photo kept with a picked listing that has no price row', async () => {
    const sb = makeSb({
      inventory_items: { data: [item({ id: 'i1', canonical_item_id: 'c1' })], error: null },
      vendor_prices: { data: [], error: null },
      item_identifiers: {
        data: [
          {
            canonical_item_id: 'c1',
            selected_listing: {
              identity: {},
              imageUrl: 'https://m.media-amazon.com/images/I/a.jpg',
            },
          },
        ],
        error: null,
      },
    });
    const extras = await loadShopExtras(sb, 'org-1');
    expect(extras.get('c1')!.bestImageUrl).toBe('https://m.media-amazon.com/images/I/a.jpg');
    expect(filterLog.item_identifiers).toContainEqual(['eq', 'organization_id', 'org-1']);
  });

  it('prefers the price row photo over the picked listing photo', async () => {
    const sb = makeSb({
      inventory_items: { data: [item({ id: 'i1', canonical_item_id: 'c1' })], error: null },
      vendor_prices: {
        data: [price({ image_url: 'https://target.scene7.com/is/image/Target/GUEST_abc' })],
        error: null,
      },
      item_identifiers: {
        data: [
          {
            canonical_item_id: 'c1',
            selected_listing: { imageUrl: 'https://m.media-amazon.com/images/I/a.jpg' },
          },
        ],
        error: null,
      },
    });
    const extras = await loadShopExtras(sb, 'org-1');
    expect(extras.get('c1')!.bestImageUrl).toBe(
      'https://target.scene7.com/is/image/Target/GUEST_abc',
    );
  });
});

describe('loadShopExtras — vendor_prices.source parsing', () => {
  const withSource = (source: string | null) =>
    load([item({ id: 'i1', canonical_item_id: 'c1' })], [price({ source })]);

  it('unwraps the engine-written "engine v1: <url>" form', async () => {
    const extras = await withSource('engine v1: https://shopa.example/p');
    expect(extras.get('c1')!.bestUrl).toBe('https://shopa.example/p');
  });

  it('accepts a bare URL', async () => {
    const extras = await withSource('https://shopa.example/p');
    expect(extras.get('c1')!.bestUrl).toBe('https://shopa.example/p');
  });

  it('never fabricates a link for a non-URL sentinel', async () => {
    const extras = await withSource('engine v1 research');
    expect(extras.get('c1')!.bestUrl).toBeNull();
  });
});

describe('loadShopExtras — read failures', () => {
  it('throws the Supabase message when the stock read fails', async () => {
    const sb = makeSb({
      inventory_items: { data: null, error: { message: 'items boom' } },
      vendor_prices: { data: [], error: null },
    });
    await expect(loadShopExtras(sb, 'org-1')).rejects.toThrow('items boom');
  });

  it('throws the Supabase message when the price read fails', async () => {
    const sb = makeSb({
      inventory_items: { data: [], error: null },
      vendor_prices: { data: null, error: { message: 'prices boom' } },
    });
    await expect(loadShopExtras(sb, 'org-1')).rejects.toThrow('prices boom');
  });

  it('reports the stock failure first when both reads fail', async () => {
    const sb = makeSb({
      inventory_items: { data: null, error: { message: 'items boom' } },
      vendor_prices: { data: null, error: { message: 'prices boom' } },
    });
    await expect(loadShopExtras(sb, 'org-1')).rejects.toThrow('items boom');
  });

  it('throws the Supabase message when the picked-listing read fails', async () => {
    const sb = makeSb({ item_identifiers: { data: null, error: { message: 'listings boom' } } });
    await expect(loadShopExtras(sb, 'org-1')).rejects.toThrow('listings boom');
  });

  it('returns an empty map when both reads come back with null data', async () => {
    const sb = makeSb({
      inventory_items: { data: null, error: null },
      vendor_prices: { data: null, error: null },
    });
    await expect(loadShopExtras(sb, 'org-1')).resolves.toEqual(new Map());
  });
});

describe('loadShopExtras — tenant scoping', () => {
  it('scopes both reads to the org, and hides removed stock and stale prices', async () => {
    const sb = makeSb({
      inventory_items: { data: [item({ id: 'i1', canonical_item_id: 'c1' })], error: null },
      vendor_prices: { data: [price({ inventory_item_id: 'i1' })], error: null },
    });
    await loadShopExtras(sb, 'org-1');

    // Dropping either org filter is a cross-tenant leak — a P0, not a cosmetic
    // omission — and every assertion above this one still passes without them.
    expect(filterLog.inventory_items).toContainEqual(['eq', 'organization_id', 'org-1']);
    expect(filterLog.vendor_prices).toContainEqual(['eq', 'organization_id', 'org-1']);
    // Soft-removed stock must never reach a card, and only the current price may.
    expect(filterLog.inventory_items).toContainEqual(['is', 'removed_at', null]);
    expect(filterLog.vendor_prices).toContainEqual(['eq', 'is_current', true]);
  });
});

describe('loadShopExtras — sellers that must be verified first', () => {
  it('reads each seller’s verification flag, so the card never quotes a refused seller', async () => {
    const extras = await load(
      [item({ id: 'i1', canonical_item_id: 'c1' })],
      [
        price({
          vendor_id: 'amz',
          unit_price: 1,
          vendors: { name: 'Amazon', verify_before_ordering: true },
        }),
        price({
          vendor_id: 'wm',
          unit_price: 2,
          vendors: { name: 'Walmart', verify_before_ordering: false },
        }),
      ],
    );
    expect(extras.get('c1')).toMatchObject({
      bestVendorId: 'wm',
      bestNeedsVerification: false,
      bestIsLowest: false,
    });
  });
});
