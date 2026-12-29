import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '@/lib/logger';
import type { UnifiedCard } from '@/lib/buy/unified-board';
import { loadDealsBoard, loadDealsPriceHistory } from '../deals-load';

const ORG = 'org-1';
const ITEM = 'i-store';
const KEY = 'c-gloves';

/** Fixed clock: the window cutoff and every "days ago" date derive from it. */
const NOW = '2026-09-09T12:00:00.000Z';
/** What `gte('quoted_at', …)` must ask for — a year before NOW, to the ms. */
const WINDOW_START = '2025-09-09T12:00:00.000Z';

interface PriceRow {
  inventory_item_id: string | null;
  unit_price: number | null;
  shipping: number | null;
  pack_size: number | null;
  quoted_at: string;
  source: string | null;
}

/** One recorded read, so a test can assert the org scope and the window. */
interface Query {
  table: string;
  eq: [string, unknown][];
  in: [string, readonly unknown[]][];
  gte: [string, unknown][];
  order: [string, unknown][];
}

/**
 * Minimal Supabase-like stub, shaped like the makeSb in `board-load.test.ts` but
 * with the filter arguments recorded: this read is the ONLY place Deals talks to
 * the database, so its scope and its single-round-trip promise are behavior.
 */
function makeSb(result: { data: PriceRow[] | null; error: { message: string } | null }) {
  const queries: Query[] = [];
  const from = vi.fn((table: string) => {
    const q: Query = { table, eq: [], in: [], gte: [], order: [] };
    queries.push(q);
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        q.eq.push([column, value]);
        return builder;
      },
      in: (column: string, values: readonly unknown[]) => {
        q.in.push([column, values]);
        return builder;
      },
      gte: (column: string, value: unknown) => {
        q.gte.push([column, value]);
        return builder;
      },
      order: (column: string, options: unknown) => {
        q.order.push([column, options]);
        return builder;
      },
      then: (onF: (v: unknown) => unknown) => Promise.resolve(result).then(onF),
    };
    return builder;
  });
  return { sb: { from } as never, from, queries };
}

const row = (over: Partial<PriceRow> & Pick<PriceRow, 'quoted_at'>): PriceRow => ({
  inventory_item_id: ITEM,
  unit_price: 10,
  shipping: 0,
  pack_size: 1,
  source: null,
  ...over,
});

/** Load history for rows that all belong to one board product unless told otherwise. */
function historyFor(rows: PriceRow[], keyByItemId = new Map([[ITEM, KEY]])) {
  const { sb } = makeSb({ data: rows, error: null });
  return loadDealsPriceHistory(sb, ORG, keyByItemId);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

describe('loadDealsPriceHistory — the one read', () => {
  it('does not touch the database when the board has no products', async () => {
    const { sb, from } = makeSb({ data: [], error: null });
    const history = await loadDealsPriceHistory(sb, ORG, new Map());
    expect(from).not.toHaveBeenCalled();
    expect(history.metrics.size).toBe(0);
    expect(history.previousLowAt.size).toBe(0);
  });

  it('asks once, org-scoped, for every board item inside the 365-day window', async () => {
    const { sb, from, queries } = makeSb({ data: [], error: null });
    await loadDealsPriceHistory(
      sb,
      ORG,
      new Map([
        ['i-a', 'c-a'],
        ['i-b', 'c-b'],
      ]),
    );
    // One round trip for the whole board — the per-item RPC would be the N+1
    // the busiest page in the app can least afford.
    expect(from).toHaveBeenCalledTimes(1);
    const q = queries[0]!;
    expect(q.table).toBe('vendor_prices');
    expect(q.eq).toEqual([['organization_id', ORG]]);
    expect(q.in).toEqual([['inventory_item_id', ['i-a', 'i-b']]]);
    expect(q.gte).toEqual([['quoted_at', WINDOW_START]]);
    expect(q.order).toEqual([['quoted_at', { ascending: false }]]);
  });
});

describe('loadDealsPriceHistory — when there is nothing to read', () => {
  it('returns empty maps and warns instead of breaking the board on a read error', async () => {
    const { sb } = makeSb({ data: null, error: { message: 'permission denied' } });
    const history = await loadDealsPriceHistory(sb, ORG, new Map([[ITEM, KEY]]));
    expect(history.metrics.size).toBe(0);
    expect(history.previousLowAt.size).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith('deals: could not load price history', {
      organizationId: ORG,
      error: 'permission denied',
    });
  });

  it('treats a null payload as "no history" rather than an error', async () => {
    const { sb } = makeSb({ data: null, error: null });
    const history = await loadDealsPriceHistory(sb, ORG, new Map([[ITEM, KEY]]));
    expect(history.metrics.size).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('leaves a product out of both maps when nothing it recorded had a price', async () => {
    // The board reads `metrics.get(key) ?? null`, so absent means "no deal" —
    // which is what an unpriced row must produce, never a $0 phantom record low.
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: null, shipping: null }),
    ]);
    expect(history.metrics.has(KEY)).toBe(false);
    expect(history.previousLowAt.has(KEY)).toBe(false);
  });

  it('ignores a price row whose item is not on the board', async () => {
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', inventory_item_id: 'i-elsewhere' }),
    ]);
    expect(history.metrics.size).toBe(0);
  });

  it('ignores a price row with no item at all', async () => {
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', inventory_item_id: null }),
    ]);
    expect(history.metrics.size).toBe(0);
  });
});

describe('loadDealsPriceHistory — landed unit cost', () => {
  it('amortizes shipping across the pack', async () => {
    // $10/unit plus $6 shipping on a 3-pack lands at $12, not $16.
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: 10, shipping: 6, pack_size: 3 }),
    ]);
    expect(history.metrics.get(KEY)?.current).toBe(12);
  });

  it('reads a missing or zero pack size as a single unit rather than dividing by it', async () => {
    // Without the `|| 1` guard a pack_size of 0 makes shipping — and the whole
    // product's price history — Infinity.
    for (const packSize of [null, 0]) {
      const history = await historyFor([
        row({
          quoted_at: '2026-09-01T00:00:00Z',
          unit_price: 10,
          shipping: 5,
          pack_size: packSize,
        }),
      ]);
      expect(history.metrics.get(KEY)?.current).toBe(15);
    }
  });

  it('still lands a cost when only the shipping was recorded', async () => {
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: null, shipping: 8, pack_size: 4 }),
    ]);
    expect(history.metrics.get(KEY)?.current).toBe(2);
  });

  it('counts a zero-cost row as no observation at all', async () => {
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: 0 }),
      row({ quoted_at: '2026-08-01T00:00:00Z', unit_price: 6 }),
    ]);
    const metrics = history.metrics.get(KEY)!;
    expect(metrics.sampleSize).toBe(1);
    expect(metrics.current).toBe(6);
    // One real observation is not a record, so there is no earlier date to cite.
    expect(history.previousLowAt.get(KEY)).toBeNull();
  });
});

describe('loadDealsPriceHistory — one entry per canonical product', () => {
  it('pools the same product across rooms under its canonical key', async () => {
    // Three stock rows in three rooms share a canonical_item_id; Deals asks
    // about the product, not the room it happens to sit in.
    const history = await historyFor(
      [
        row({ quoted_at: '2026-09-01T00:00:00Z', inventory_item_id: 'i-a', unit_price: 9 }),
        row({ quoted_at: '2026-08-01T00:00:00Z', inventory_item_id: 'i-b', unit_price: 4 }),
        row({ quoted_at: '2026-07-01T00:00:00Z', inventory_item_id: 'i-c', unit_price: 12 }),
      ],
      new Map([
        ['i-a', KEY],
        ['i-b', KEY],
        ['i-c', KEY],
      ]),
    );
    expect(history.metrics.size).toBe(1);
    const metrics = history.metrics.get(KEY)!;
    expect(metrics.sampleSize).toBe(3);
    expect(metrics.current).toBe(9);
    expect(metrics.low).toBe(4);
    expect(metrics.high).toBe(12);
  });

  it('keeps two products apart when their rows arrive interleaved', async () => {
    const history = await historyFor(
      [
        row({ quoted_at: '2026-09-01T00:00:00Z', inventory_item_id: 'i-a', unit_price: 9 }),
        row({ quoted_at: '2026-09-01T00:00:00Z', inventory_item_id: 'i-b', unit_price: 30 }),
        row({ quoted_at: '2026-08-01T00:00:00Z', inventory_item_id: 'i-a', unit_price: 4 }),
      ],
      new Map([
        ['i-a', KEY],
        ['i-b', 'c-wipes'],
      ]),
    );
    expect(history.metrics.get(KEY)?.low).toBe(4);
    expect(history.metrics.get('c-wipes')?.low).toBe(30);
    expect(history.metrics.get('c-wipes')?.sampleSize).toBe(1);
  });
});

describe('loadDealsPriceHistory — the date behind "lowest since"', () => {
  it('dates the cheapest EARLIER observation, not the price being quoted now', async () => {
    // "Lowest since July" is a claim about the past: the current price is the
    // record, so it can never also be the record it beat.
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: 5 }),
      row({ quoted_at: '2026-08-01T00:00:00Z', unit_price: 9 }),
      row({ quoted_at: '2026-07-01T00:00:00Z', unit_price: 7 }),
    ]);
    expect(history.metrics.get(KEY)?.low).toBe(5);
    expect(history.previousLowAt.get(KEY)).toBe('2026-07-01T00:00:00Z');
  });

  it('has no earlier low to name from a single observation', async () => {
    const history = await historyFor([row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: 5 })]);
    expect(history.previousLowAt.get(KEY)).toBeNull();
  });

  it('names the most recent of two earlier observations that tie on price', async () => {
    // August and July both cost $7; the honest claim is the nearer date.
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: 5 }),
      row({ quoted_at: '2026-08-01T00:00:00Z', unit_price: 7 }),
      row({ quoted_at: '2026-07-01T00:00:00Z', unit_price: 7 }),
    ]);
    expect(history.previousLowAt.get(KEY)).toBe('2026-08-01T00:00:00Z');
  });

  it('does not trust the order the rows arrived in', async () => {
    // The query asks for newest-first, but pooling rooms interleaves them, so
    // "current" is decided by the timestamp and nothing else.
    const history = await historyFor([
      row({ quoted_at: '2026-06-01T00:00:00Z', unit_price: 20 }),
      row({ quoted_at: '2026-07-15T00:00:00Z', unit_price: 8 }),
      row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: 12 }),
    ]);
    const metrics = history.metrics.get(KEY)!;
    expect(metrics.current).toBe(12);
    expect(metrics.currentObservedAt).toBe('2026-09-01T00:00:00Z');
    expect(history.previousLowAt.get(KEY)).toBe('2026-07-15T00:00:00Z');
  });
});

describe('loadDealsPriceHistory — columns the baseline depends on', () => {
  it('carries pack size through as the volume weight, not just as a divisor', async () => {
    // The baseline is volume-weighted: (10 + 10 + 4x10) / 12 = $5, so the
    // current $10 reads as double it. Drop pack_size and the flat mean of $8
    // would quietly report a quarter of that.
    const history = await historyFor([
      row({ quoted_at: '2026-09-01T00:00:00Z', unit_price: 10, pack_size: 1 }),
      row({ quoted_at: '2026-08-25T00:00:00Z', unit_price: 10, pack_size: 1 }),
      row({ quoted_at: '2026-08-20T00:00:00Z', unit_price: 4, pack_size: 10 }),
    ]);
    expect(history.metrics.get(KEY)?.pctFromBaseline).toBe(1);
  });

  it('carries the source through, so an invoice row can still be ground truth', async () => {
    // Under the three-sample minimum the baseline falls back to the latest
    // invoice-tagged price ($20), not to the newest quote.
    const history = await historyFor([
      row({
        quoted_at: '2026-09-01T00:00:00Z',
        unit_price: 10,
        source: 'engine v1: https://shopa.example/p',
      }),
      row({ quoted_at: '2026-08-20T00:00:00Z', unit_price: 20, source: 'invoice #55' }),
    ]);
    expect(history.metrics.get(KEY)?.pctFromBaseline).toBe(-0.5);
  });
});

describe('loadDealsBoard — the Deals board for the buy page', () => {
  /** A calm (not already queued) board card for one stock row. */
  function card(itemId: string, canonicalKey: string, displayName: string): UnifiedCard {
    return {
      card: { itemId, canonicalKey, displayName },
      restock: null,
      effectiveUrgency: 'low',
    } as unknown as UnifiedCard;
  }

  it('reads the history of every card on the board in one query, keyed by its product', async () => {
    const { sb, from, queries } = makeSb({ data: [], error: null });
    await loadDealsBoard(sb, ORG, [card('i-a', 'c-a', 'Gloves'), card('i-b', 'c-b', 'Wipes')], NOW);
    expect(from).toHaveBeenCalledTimes(1);
    expect(queries[0]!.in).toEqual([['inventory_item_id', ['i-a', 'i-b']]]);
  });

  it('turns a recent low price into a deal', async () => {
    const { sb } = makeSb({
      data: [
        row({ quoted_at: '2026-09-08T00:00:00Z', unit_price: 5 }),
        row({ quoted_at: '2026-08-01T00:00:00Z', unit_price: 9 }),
        row({ quoted_at: '2026-07-01T00:00:00Z', unit_price: 7 }),
      ],
      error: null,
    });
    const board = await loadDealsBoard(sb, ORG, [card(ITEM, KEY, 'Gloves')], NOW);
    expect(board.count).toBe(1);
    expect(board.groups[0]?.key).toBe('lowest');
    expect(board.groups[0]?.items[0]).toMatchObject({
      productKey: KEY,
      displayName: 'Gloves',
      currentPrice: 5,
      // Dated against the clock it was given: the day before NOW.
      priceDateLabel: 'Price from yesterday',
    });
    // "Worth considering" needs a catalogue nobody has built yet; it stays empty.
    expect(board.groups.some((g) => g.key === 'consider')).toBe(false);
  });

  it('keeps an old low price as a deal, showing its date', async () => {
    // 16 days before NOW: still the lowest recorded, and it says when it is from.
    const { sb } = makeSb({
      data: [
        row({ quoted_at: '2026-08-24T00:00:00Z', unit_price: 5 }),
        row({ quoted_at: '2026-08-01T00:00:00Z', unit_price: 9 }),
        row({ quoted_at: '2026-07-01T00:00:00Z', unit_price: 7 }),
      ],
      error: null,
    });
    const board = await loadDealsBoard(sb, ORG, [card(ITEM, KEY, 'Gloves')], NOW);
    expect(board.count).toBe(1);
    expect(board.groups[0]?.items[0]?.priceDateLabel).toBe('Price from Aug 24');
  });

  it('is an empty board, not a broken page, when the history cannot be read', async () => {
    const { sb } = makeSb({ data: null, error: { message: 'permission denied' } });
    const board = await loadDealsBoard(sb, ORG, [card(ITEM, KEY, 'Gloves')], NOW);
    expect(board).toEqual({ groups: [], count: 0 });
  });
});
