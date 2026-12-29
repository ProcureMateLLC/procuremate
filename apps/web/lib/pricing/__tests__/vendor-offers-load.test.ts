import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { loadVendorOffers } from '../vendor-offers-load';

const ORG = 'org-1';
const ITEM = '11111111-1111-4111-8111-111111111111';
const SIBLING = '22222222-2222-4222-8222-222222222222';
const QUOTED = '2026-09-20T00:00:00+00:00';

/** A row of `vendor_offers_for_item`. */
function offerRow(over: Record<string, unknown> = {}) {
  return {
    vendor_id: 'v1',
    vendor_name: 'ShopA',
    unit_price: 4,
    shipping: 0,
    pack_size: 1,
    trust_score: 70,
    lead_days: 3,
    is_default: false,
    quoted_at: QUOTED,
    ...over,
  };
}

/** A current `vendor_prices` row, with its vendor embedded. */
function priceRow(item: string, vendor: string, source: string | null, verify = false) {
  return {
    inventory_item_id: item,
    vendor_id: vendor,
    source,
    vendors: { verify_before_ordering: verify },
  };
}

interface Fake {
  canonical?: string | null;
  siblings?: string[];
  /** RPC rows per inventory item id. */
  offers: Record<string, ReturnType<typeof offerRow>[]>;
  prices: ReturnType<typeof priceRow>[];
  rpcError?: string;
  priceError?: string;
}

function fakeSb(fake: Fake) {
  const rpcItems: string[] = [];
  const priceScopes: string[][] = [];
  const sb = {
    rpc: (_fn: string, args: { p_item: string }) => {
      rpcItems.push(args.p_item);
      return Promise.resolve(
        fake.rpcError
          ? { data: null, error: { message: fake.rpcError } }
          : { data: fake.offers[args.p_item] ?? [], error: null },
      );
    },
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      const self = () => b;
      b.select = self;
      b.eq = self;
      b.is = self;
      b.in = (_col: string, ids: string[]) => {
        if (table === 'vendor_prices') priceScopes.push(ids);
        return b;
      };
      // inventory_items: the canonical lookup, then the sibling rows.
      b.maybeSingle = () =>
        Promise.resolve({ data: { canonical_item_id: fake.canonical ?? null }, error: null });
      b.then = (onFulfilled: (v: unknown) => unknown) =>
        Promise.resolve(
          table === 'inventory_items'
            ? { data: (fake.siblings ?? []).map((id) => ({ id })), error: null }
            : fake.priceError
              ? { data: null, error: { message: fake.priceError } }
              : { data: fake.prices, error: null },
        ).then(onFulfilled);
      return b;
    },
  };
  return { sb: sb as unknown as SupabaseClient<Database>, rpcItems, priceScopes };
}

describe('loadVendorOffers — the product across rooms', () => {
  it('reads the offers and prices of every room-row of the same product', async () => {
    const { sb, rpcItems, priceScopes } = fakeSb({
      canonical: 'canon-1',
      siblings: [ITEM, SIBLING],
      offers: {},
      prices: [],
    });
    await loadVendorOffers(sb, ORG, ITEM);
    expect(rpcItems).toEqual([ITEM, SIBLING]);
    expect(priceScopes).toEqual([[ITEM, SIBLING]]);
  });

  it('reads just the item when it has no canonical id', async () => {
    const { sb, rpcItems } = fakeSb({ canonical: null, offers: {}, prices: [] });
    await loadVendorOffers(sb, ORG, ITEM);
    expect(rpcItems).toEqual([ITEM]);
  });

  it('keeps one offer per vendor across rooms, the cheapest landed, cheapest first', async () => {
    const { sb } = fakeSb({
      canonical: 'canon-1',
      siblings: [ITEM, SIBLING],
      offers: {
        [ITEM]: [offerRow({ unit_price: 9 }), offerRow({ vendor_id: 'v2', unit_price: 5 })],
        [SIBLING]: [offerRow({ unit_price: 4 })],
      },
      prices: [],
    });
    const offers = await loadVendorOffers(sb, ORG, ITEM);
    expect(offers.map((o) => [o.vendorId, o.unitPrice])).toEqual([
      ['v1', 4],
      ['v2', 5],
    ]);
  });

  it('maps an offer, with shipping amortized over the pack', async () => {
    const { sb } = fakeSb({
      offers: { [ITEM]: [offerRow({ unit_price: 2, shipping: 5, pack_size: 10 })] },
      prices: [priceRow(ITEM, 'v1', 'https://shopa.test/p')],
    });
    const [offer] = await loadVendorOffers(sb, ORG, ITEM);
    expect(offer).toEqual({
      vendorId: 'v1',
      vendorName: 'ShopA',
      unitPrice: 2,
      shipping: 5,
      packSize: 10,
      landedUnit: 2.5,
      trustScore: 70,
      isDefault: false,
      quotedAt: QUOTED,
      sourceUrl: 'https://shopa.test/p',
      verifyBeforeOrdering: false,
    });
  });
});

describe('loadVendorOffers — the product page', () => {
  it('takes the page from the same price row as the offer, never a sibling room’s', async () => {
    // The chosen offer is the sibling room's 10-pack; the item's own row is a
    // single at another page. The page must be the 10-pack's, or a live price
    // would be read from one listing and divided by the other's pack size.
    const { sb } = fakeSb({
      canonical: 'canon-1',
      siblings: [ITEM, SIBLING],
      offers: {
        [ITEM]: [offerRow({ unit_price: 9, pack_size: 1 })],
        [SIBLING]: [offerRow({ unit_price: 4, pack_size: 10 })],
      },
      prices: [
        priceRow(ITEM, 'v1', 'https://shopa.test/single'),
        priceRow(SIBLING, 'v1', 'https://shopa.test/ten-pack'),
      ],
    });
    const [offer] = await loadVendorOffers(sb, ORG, ITEM);
    expect(offer).toMatchObject({ packSize: 10, sourceUrl: 'https://shopa.test/ten-pack' });
  });

  it('offers a store’s linked listing over a cheaper unlinked price in another room', async () => {
    // An invoice, or research that found no page, must not hide the listing
    // the store can be ordered from — and the linked row's own price and pack
    // come with its page, never the unlinked row's.
    const { sb } = fakeSb({
      canonical: 'canon-1',
      siblings: [ITEM, SIBLING],
      offers: {
        [ITEM]: [offerRow({ unit_price: 4, pack_size: 10 })],
        [SIBLING]: [offerRow({ unit_price: 9, pack_size: 1 })],
      },
      prices: [
        priceRow(ITEM, 'v1', 'engine v1 research'),
        priceRow(SIBLING, 'v1', 'https://shopa.test/single'),
      ],
    });
    const offers = await loadVendorOffers(sb, ORG, ITEM);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      unitPrice: 9,
      packSize: 1,
      sourceUrl: 'https://shopa.test/single',
    });
  });

  it('offers the cheapest unlinked price, with no page, for a store with no listing', async () => {
    const { sb } = fakeSb({
      canonical: 'canon-1',
      siblings: [ITEM, SIBLING],
      offers: {
        [ITEM]: [offerRow({ unit_price: 9, pack_size: 1 })],
        [SIBLING]: [offerRow({ unit_price: 4, pack_size: 10 })],
      },
      prices: [priceRow(ITEM, 'v1', 'invoice'), priceRow(SIBLING, 'v1', 'engine v1 research')],
    });
    const offers = await loadVendorOffers(sb, ORG, ITEM);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ unitPrice: 4, packSize: 10, sourceUrl: null });
  });

  it.each([
    ['an engine-written "engine v1: <url>" source', 'engine v1: https://shopa.test/p'],
    ['a bare URL source', 'https://shopa.test/p'],
  ])('links out from %s', async (_label, source) => {
    const { sb } = fakeSb({
      offers: { [ITEM]: [offerRow()] },
      prices: [priceRow(ITEM, 'v1', source)],
    });
    expect((await loadVendorOffers(sb, ORG, ITEM))[0]!.sourceUrl).toBe('https://shopa.test/p');
  });

  it('invents no link for a non-URL sentinel source', async () => {
    const { sb } = fakeSb({
      offers: { [ITEM]: [offerRow()] },
      prices: [priceRow(ITEM, 'v1', 'engine v1 research')],
    });
    expect((await loadVendorOffers(sb, ORG, ITEM))[0]!.sourceUrl).toBeNull();
  });
});

describe('loadVendorOffers — ordering rules', () => {
  it('says when the vendor must be verified before anyone orders from it', async () => {
    const { sb } = fakeSb({
      offers: { [ITEM]: [offerRow(), offerRow({ vendor_id: 'v2', unit_price: 5 })] },
      prices: [
        priceRow(ITEM, 'v1', 'https://shopa.test/p', true),
        priceRow(ITEM, 'v2', 'https://shopb.test/p'),
      ],
    });
    const offers = await loadVendorOffers(sb, ORG, ITEM);
    expect(offers.map((o) => [o.vendorId, o.verifyBeforeOrdering])).toEqual([
      ['v1', true],
      ['v2', false],
    ]);
  });
});

describe('loadVendorOffers — failures', () => {
  it('throws when the offer read fails', async () => {
    const { sb } = fakeSb({ offers: {}, prices: [], rpcError: 'connection reset' });
    await expect(loadVendorOffers(sb, ORG, ITEM)).rejects.toThrow('connection reset');
  });

  it('throws when the price read fails', async () => {
    const { sb } = fakeSb({ offers: {}, prices: [], priceError: 'timeout' });
    await expect(loadVendorOffers(sb, ORG, ITEM)).rejects.toThrow('timeout');
  });
});
