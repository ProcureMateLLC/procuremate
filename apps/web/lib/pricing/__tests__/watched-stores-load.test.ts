import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CanonicalOffers from '../canonical-offers';

// The product's rooms come from the shared sibling read (tested on its own);
// the real one-best-price-per-store collapse stays in.
const siblings = vi.hoisted(() => vi.fn());
vi.mock('../canonical-offers', async (importOriginal) => ({
  ...(await importOriginal<typeof CanonicalOffers>()),
  canonicalSiblingIds: siblings,
}));

import { loadWatchedStores } from '../watched-stores-load';

const ORG = 'org-1';
const ITEM = 'i-gloves';
/** The same product stocked in another room. */
const SIBLING = 'i-gloves-room-b';
const NOW = '2026-09-23T15:00:00.000Z';
const daysAgo = (days: number): string =>
  new Date(Date.parse(NOW) - days * 86_400_000).toISOString();

interface PriceRow {
  id: string;
  inventory_item_id: string;
  vendor_id: string;
  unit_price: number;
  pack_size: number;
  shipping: number;
  source: string | null;
  quoted_at: string;
  vendors: { name: string; verify_before_ordering: boolean } | null;
}
interface WatchRow {
  vendor_id: string;
  watching: boolean;
  last_attempt_at: string | null;
  last_failure_reason: string | null;
}

const price = (over: Partial<PriceRow> & Pick<PriceRow, 'id' | 'vendor_id'>): PriceRow => ({
  inventory_item_id: ITEM,
  unit_price: 0.2,
  pack_size: 100,
  shipping: 5,
  source: `engine v1: https://${over.vendor_id}.example/p/gloves`,
  quoted_at: daysAgo(3),
  vendors: { name: `Store ${over.vendor_id}`, verify_before_ordering: false },
  ...over,
});

const watchRow = (vendor_id: string, over: Partial<WatchRow> = {}): WatchRow => ({
  vendor_id,
  watching: true,
  last_attempt_at: null,
  last_failure_reason: null,
  ...over,
});

/**
 * Supabase-like stub: one result per table (on price_watches, the cost read is
 * the one filtering out unmeasured checks), with every filter recorded. The
 * product's rooms come from the mocked `canonicalSiblingIds`.
 */
interface SbOptions {
  item?: { id: string; canonical_item_id: string | null } | null;
  prices?: PriceRow[];
  watches?: WatchRow[];
  costs?: { last_check_cost_micros: number }[];
  failOn?: string | null;
}

function makeSb({
  item = { id: ITEM, canonical_item_id: 'c-gloves' },
  prices = [],
  watches = [],
  costs = [],
  failOn = null,
}: SbOptions = {}) {
  const queries: { table: string; calls: [string, unknown[]][] }[] = [];
  const from = vi.fn((table: string) => {
    const calls: [string, unknown[]][] = [];
    queries.push({ table, calls });
    const result = (): { data: unknown; error: { message: string } | null } => {
      if (failOn === table) return { data: null, error: { message: `${table} unavailable` } };
      if (table === 'inventory_items') return { data: item, error: null };
      if (table === 'vendor_prices') return { data: prices, error: null };
      const isCostRead = calls.some(([m]) => m === 'not');
      return { data: isCostRead ? costs : watches, error: null };
    };
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'not', 'order', 'limit']) {
      chain[m] = (...args: unknown[]) => {
        calls.push([m, args]);
        return chain;
      };
    }
    chain.maybeSingle = () => Promise.resolve(result());
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(result()).then(resolve, reject);
    return chain;
  });
  return { sb: { from } as never, queries };
}

const filters = (calls: [string, unknown[]][]) => calls.filter(([m]) => m !== 'select');

beforeEach(() => {
  siblings.mockReset();
  siblings.mockResolvedValue([ITEM, SIBLING]);
});

describe('loadWatchedStores — scope', () => {
  it('is null for an item that is not in this workspace', async () => {
    const { sb, queries } = makeSb({ item: null });
    expect(await loadWatchedStores(sb, ORG, ITEM, NOW)).toBeNull();
    expect(filters(queries[0]!.calls)).toEqual([
      ['eq', ['id', ITEM]],
      ['eq', ['organization_id', ORG]],
    ]);
    expect(queries).toHaveLength(1);
    expect(siblings).not.toHaveBeenCalled();
  });

  it('reads the current prices of every room that stocks the product, as Compare stores does', async () => {
    const { sb, queries } = makeSb();
    await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(siblings).toHaveBeenCalledWith(sb, ORG, ITEM);
    const read = queries.find((q) => q.table === 'vendor_prices')!;
    expect(filters(read.calls)).toEqual([
      ['eq', ['organization_id', ORG]],
      ['in', ['inventory_item_id', [ITEM, SIBLING]]],
      ['eq', ['is_current', true]],
    ]);
  });

  it('reads the watches of the product by its catalog id, shared by every room', async () => {
    const { sb, queries } = makeSb();
    await loadWatchedStores(sb, ORG, ITEM, NOW);
    const read = queries.find((q) => q.table === 'price_watches')!;
    expect(filters(read.calls)).toEqual([
      ['eq', ['organization_id', ORG]],
      ['eq', ['canonical_item_id', 'c-gloves']],
    ]);
  });

  it('reads the watches of the stock row itself when it has no catalog id', async () => {
    siblings.mockResolvedValue([ITEM]);
    const { sb, queries } = makeSb({ item: { id: ITEM, canonical_item_id: null } });
    await loadWatchedStores(sb, ORG, ITEM, NOW);
    const read = queries.find((q) => q.table === 'price_watches')!;
    expect(filters(read.calls)).toEqual([
      ['eq', ['organization_id', ORG]],
      ['eq', ['inventory_item_id', ITEM]],
    ]);
  });

  it('throws on a read error rather than showing an empty list', async () => {
    const { sb } = makeSb({ failOn: 'vendor_prices' });
    await expect(loadWatchedStores(sb, ORG, ITEM, NOW)).rejects.toThrow(
      'vendor_prices unavailable',
    );
  });
});

describe('loadWatchedStores — the store list', () => {
  it('keeps only prices with a product link, and shapes each row', async () => {
    const { sb } = makeSb({
      prices: [
        price({ id: 'p-linked', vendor_id: 'uline', quoted_at: daysAgo(2) }),
        price({ id: 'p-estimate', vendor_id: 'guess', source: 'estimate' }),
      ],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.stores).toEqual([
      {
        priceId: 'p-linked',
        vendorId: 'uline',
        vendorName: 'Store uline',
        verifyBeforeOrdering: false,
        unitPrice: 0.2,
        packSize: 100,
        shipping: 5,
        packTotal: 25,
        sourceUrl: 'https://uline.example/p/gloves',
        removable: true,
        watching: false,
        freshness: {
          tier: 'fresh',
          label: 'Checked 2 days ago',
          detail: null,
          failureReason: null,
          ageDays: 2,
        },
      },
    ]);
  });

  it('lists each store once across rooms, at its cheapest delivered price, cheapest first', async () => {
    const { sb } = makeSb({
      prices: [
        // Uline: $25 delivered for 100 here, $23 for 100 in room B.
        price({ id: 'p-uline-here', vendor_id: 'uline', unit_price: 0.2, shipping: 5 }),
        price({
          id: 'p-uline-b',
          vendor_id: 'uline',
          inventory_item_id: SIBLING,
          unit_price: 0.18,
          shipping: 5,
        }),
        // Staples: $0.19 each but no shipping on a 100-pack — $19 delivered.
        price({ id: 'p-staples', vendor_id: 'staples', unit_price: 0.19, shipping: 0 }),
      ],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.stores.map((s) => s.priceId)).toEqual(['p-staples', 'p-uline-b']);
  });

  it('never lets an unlinked price in one room hide a linked price in another', async () => {
    const { sb } = makeSb({
      prices: [
        price({ id: 'p-cheap-unlinked', vendor_id: 'uline', unit_price: 0.1, source: null }),
        price({ id: 'p-linked-b', vendor_id: 'uline', inventory_item_id: SIBLING }),
      ],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.stores.map((s) => s.priceId)).toEqual(['p-linked-b']);
  });

  it("can remove only a price that belongs to this room's stock row", async () => {
    const { sb } = makeSb({
      prices: [
        price({ id: 'p-here', vendor_id: 'uline' }),
        price({ id: 'p-room-b', vendor_id: 'staples', inventory_item_id: SIBLING }),
      ],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.stores.map((s) => [s.priceId, s.removable])).toEqual([
      ['p-here', true],
      ['p-room-b', false],
    ]);
  });

  it('marks the stores being watched', async () => {
    const { sb } = makeSb({
      prices: [
        price({ id: 'p1', vendor_id: 'uline' }),
        price({ id: 'p2', vendor_id: 'staples', unit_price: 0.3 }),
      ],
      watches: [watchRow('uline'), watchRow('staples', { watching: false })],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.stores.map((s) => [s.vendorId, s.watching])).toEqual([
      ['uline', true],
      ['staples', false],
    ]);
  });

  it('shows a check that failed after the price was found as failed', async () => {
    const { sb } = makeSb({
      prices: [price({ id: 'p1', vendor_id: 'uline', quoted_at: daysAgo(9) })],
      watches: [
        watchRow('uline', { last_attempt_at: daysAgo(2), last_failure_reason: 'not_found' }),
      ],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.stores[0]?.freshness).toMatchObject({
      tier: 'failed',
      label: 'Last attempt failed · price is 9 days old',
      detail: "The store didn't show a price for this product.",
    });
  });

  it('ignores a failure reason it does not know rather than inventing one', async () => {
    const { sb } = makeSb({
      prices: [price({ id: 'p1', vendor_id: 'uline', quoted_at: daysAgo(1) })],
      watches: [watchRow('uline', { last_attempt_at: NOW, last_failure_reason: 'mystery' })],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.stores[0]?.freshness.tier).toBe('fresh');
  });

  it('lists stores watched for the product that have no linked price in any room', async () => {
    // Saving must send these back unchanged, or it would switch them off.
    const { sb } = makeSb({
      prices: [
        price({ id: 'p1', vendor_id: 'uline' }),
        price({ id: 'p2', vendor_id: 'staples', inventory_item_id: SIBLING }),
        price({ id: 'p3', vendor_id: 'unlinked', source: null }),
      ],
      watches: [
        watchRow('uline'),
        watchRow('staples'),
        watchRow('grainger'),
        watchRow('unlinked'),
        watchRow('old', { watching: false }),
      ],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.hiddenWatchedVendorIds).toEqual(['grainger', 'unlinked']);
  });
});

describe('loadWatchedStores — the cost of a check', () => {
  it("estimates from this workspace's own measured checks", async () => {
    const { sb, queries } = makeSb({
      costs: [
        { last_check_cost_micros: 30_000 },
        { last_check_cost_micros: 10_000 },
        { last_check_cost_micros: 40_000 },
      ],
    });
    const view = await loadWatchedStores(sb, ORG, ITEM, NOW);
    expect(view?.checkCostMicros).toBe(30_000);
    const read = queries.filter((q) => q.table === 'price_watches')[1]!;
    expect(filters(read.calls)).toEqual([
      ['eq', ['organization_id', ORG]],
      ['not', ['last_check_cost_micros', 'is', null]],
      ['order', ['last_attempt_at', { ascending: false }]],
      ['limit', [50]],
    ]);
  });

  it('states a cost from the first measured check', async () => {
    const { sb } = makeSb({ costs: [{ last_check_cost_micros: 30_000 }] });
    expect((await loadWatchedStores(sb, ORG, ITEM, NOW))?.checkCostMicros).toBe(30_000);
  });

  it('has no estimate before any check has been measured', async () => {
    const { sb } = makeSb();
    expect((await loadWatchedStores(sb, ORG, ITEM, NOW))?.checkCostMicros).toBeNull();
  });
});
