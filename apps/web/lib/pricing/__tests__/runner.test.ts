// apps/web/lib/pricing/__tests__/runner.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ prefilter: vi.fn(), hasAiCredit: vi.fn() }));
vi.mock('../pre-filter', () => ({ prefilterPair: mocks.prefilter }));
vi.mock('@/lib/ai-credit/gate', () => ({ hasAiCredit: mocks.hasAiCredit }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import {
  buildStalePairs,
  refreshWatchedPrices,
  sweepStalePrices,
  SWEEP_CAP,
  DEFAULT_STALE_MS,
  type VendorRow,
  type ItemRow,
} from '../runner';
import type { PricedOffer, ResearchPriceFn, ResearchResult } from '../research';

const NOW = new Date('2026-05-25T10:00:00Z').getTime();

function vendor(id: string, overrides: Partial<VendorRow> = {}): VendorRow {
  return { id, name: `Vendor ${id}`, website: null, notes: null, ...overrides };
}

function item(id: string, overrides: Partial<ItemRow> = {}): ItemRow {
  return { id, display_name: `Item ${id}`, category: null, canonical_item_id: null, ...overrides };
}

function freshOffer(): PricedOffer {
  return {
    unitPrice: 5.99,
    packSize: 1,
    shipping: null,
    taxesFees: null,
    sourceUrl: null,
    notes: null,
  };
}

/** What `researchPrice` resolves: the offer plus the metered cost of the call. */
function found(offer: PricedOffer | null, costMicros: number | null = null): ResearchResult {
  return { offer, costMicros };
}

// ---------------------------------------------------------------------------
// buildStalePairs — pure, no I/O
// ---------------------------------------------------------------------------

describe('buildStalePairs', () => {
  it('includes a pair with no existing price (missing)', () => {
    const pairs = buildStalePairs(new Map(), [vendor('v1')], [item('i1')], NOW, DEFAULT_STALE_MS);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ vendor: { id: 'v1' }, item: { id: 'i1' } });
  });

  it('excludes a fresh pair', () => {
    const prices = new Map([['v1:i1', new Date(NOW - 1000)]]); // 1 second old
    const pairs = buildStalePairs(prices, [vendor('v1')], [item('i1')], NOW, DEFAULT_STALE_MS);
    expect(pairs).toHaveLength(0);
  });

  it('includes a stale pair', () => {
    const prices = new Map([['v1:i1', new Date(NOW - 31 * 86400 * 1000)]]); // 31 days old (> 30d default)
    const pairs = buildStalePairs(prices, [vendor('v1')], [item('i1')], NOW, DEFAULT_STALE_MS);
    expect(pairs).toHaveLength(1);
  });

  it('returns all combinations for multiple vendors and items', () => {
    const pairs = buildStalePairs(
      new Map(),
      [vendor('v1'), vendor('v2')],
      [item('i1'), item('i2')],
      NOW,
      DEFAULT_STALE_MS,
    );
    expect(pairs).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// Supabase mock helper
// ---------------------------------------------------------------------------

function makeChain(result: unknown) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'is', 'not', 'in', 'or', 'order', 'limit']) {
    chain[m] = vi.fn().mockImplementation(() => chain);
  }
  chain.insert = vi.fn().mockResolvedValue({ error: null });
  chain.update = vi.fn().mockImplementation(() => chain);
  chain.maybeSingle = vi.fn().mockResolvedValue(result);
  chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  chain.catch = (fn: (e: unknown) => unknown) => Promise.resolve(result).catch(fn);
  return chain;
}

function makeSb({
  vendors: vs = [] as VendorRow[],
  items: is = [] as ItemRow[],
  prices = [] as { vendor_id: string; inventory_item_id: string; quoted_at: string }[],
  staleWindow = '14 days',
  insertError = null as { message: string } | null,
} = {}) {
  const insertMock = vi.fn().mockResolvedValue({ error: insertError });
  const sb = {
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'vendors') return makeChain({ data: vs, error: null });
      if (table === 'inventory_items') return makeChain({ data: is, error: null });
      if (table === 'org_settings') return makeChain({ data: { value: staleWindow }, error: null });
      if (table === 'vendor_prices') {
        const chain = makeChain({ data: prices, error: null });
        chain.insert = insertMock;
        return chain;
      }
      if (table === 'item_identifiers') return makeChain({ data: [], error: null });
      return makeChain({ data: [], error: null });
    }),
  };
  return { sb: sb as never, insertMock };
}

// ---------------------------------------------------------------------------
// sweepStalePrices
// ---------------------------------------------------------------------------

describe('sweepStalePrices', () => {
  it('researches and writes vendor prices for a Starter organization', async () => {
    const { sb, insertMock } = makeSb({ vendors: [vendor('v1')], items: [item('i1')] });
    const research = vi.fn<ResearchPriceFn>().mockResolvedValue(found(freshOffer()));
    expect(await sweepStalePrices(sb, 'starter-org', { research, _skipPrefilter: true })).toEqual({
      researched: 1,
      written: 1,
      capped: false,
      skipped: [],
    });
    expect(research).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: 'Item i1' }),
      expect.objectContaining({ name: 'Vendor v1' }),
      { orgId: 'starter-org', sb },
    );
    expect(insertMock).toHaveBeenCalledWith([
      expect.objectContaining({
        organization_id: 'starter-org',
        inventory_item_id: 'i1',
        vendor_id: 'v1',
        unit_price: 5.99,
      }),
    ]);
  });

  it('skips fresh pairs and writes nothing', async () => {
    const freshQuotedAt = new Date(NOW - 1000).toISOString();
    const { sb, insertMock } = makeSb({
      vendors: [vendor('v1')],
      items: [item('i1')],
      prices: [{ vendor_id: 'v1', inventory_item_id: 'i1', quoted_at: freshQuotedAt }],
    });
    const research: ResearchPriceFn = vi.fn();

    const result = await sweepStalePrices(sb, 'org-1', { research, _now: NOW });

    expect(result.researched).toBe(0);
    expect(result.written).toBe(0);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('writes a price row for a stale pair', async () => {
    const staleQuotedAt = new Date(NOW - 15 * 86400 * 1000).toISOString();
    const { sb, insertMock } = makeSb({
      vendors: [vendor('v1')],
      items: [item('i1')],
      prices: [{ vendor_id: 'v1', inventory_item_id: 'i1', quoted_at: staleQuotedAt }],
    });
    const research: ResearchPriceFn = vi.fn().mockResolvedValue(found(freshOffer()));

    const result = await sweepStalePrices(sb, 'org-1', {
      research,
      _now: NOW,
      _skipPrefilter: true,
    });

    expect(result.researched).toBe(1);
    expect(result.written).toBe(1);
    expect(insertMock).toHaveBeenCalledOnce();
    expect(insertMock).toHaveBeenCalledWith([
      expect.objectContaining({ vendor_id: 'v1', inventory_item_id: 'i1', unit_price: 5.99 }),
    ]);
  });

  it('writes shipping: 0 when offer.shipping is null', async () => {
    const { sb, insertMock } = makeSb({
      vendors: [vendor('v1')],
      items: [item('i1')],
    });
    const research: ResearchPriceFn = vi.fn().mockResolvedValue(found(freshOffer())); // shipping: null

    await sweepStalePrices(sb, 'org-1', { research, _now: NOW, _skipPrefilter: true });

    expect(insertMock).toHaveBeenCalledWith([expect.objectContaining({ shipping: 0 })]);
  });

  it('respects SWEEP_CAP and sets capped: true', async () => {
    const vs = Array.from({ length: 6 }, (_, i) => vendor(`v${i}`));
    const is = Array.from({ length: 10 }, (_, i) => item(`i${i}`));
    const { sb } = makeSb({ vendors: vs, items: is });
    const research: ResearchPriceFn = vi.fn().mockResolvedValue(found(freshOffer()));

    const result = await sweepStalePrices(sb, 'org-1', {
      research,
      _now: NOW,
      _skipPrefilter: true,
    });

    expect(result.researched).toBe(SWEEP_CAP);
    expect(result.capped).toBe(true);
  });

  it('captures per-pair research error without aborting the run', async () => {
    const { sb } = makeSb({
      vendors: [vendor('v1'), vendor('v2')],
      items: [item('i1')],
    });
    const research: ResearchPriceFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(found(freshOffer()));

    const result = await sweepStalePrices(sb, 'org-1', {
      research,
      _now: NOW,
      _skipPrefilter: true,
    });

    expect(result.researched).toBe(2);
    expect(result.written).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toBe('timeout');
  });

  it('adds to skipped when research returns null', async () => {
    const { sb } = makeSb({ vendors: [vendor('v1')], items: [item('i1')] });
    const research: ResearchPriceFn = vi.fn().mockResolvedValue(found(null));

    const result = await sweepStalePrices(sb, 'org-1', {
      research,
      _now: NOW,
      _skipPrefilter: true,
    });

    expect(result.written).toBe(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toBe('research: no price found');
  });

  it('starts nothing once the run is out of time, and says it stopped early', async () => {
    const { sb, insertMock } = makeSb({ vendors: [vendor('v1')], items: [item('i1')] });
    const research: ResearchPriceFn = vi.fn();

    const result = await sweepStalePrices(sb, 'org-1', {
      research,
      _now: NOW,
      _skipPrefilter: true,
      deadline: 0,
    });

    expect(result).toMatchObject({ researched: 0, written: 0, capped: true });
    expect(research).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// refreshWatchedPrices — the watched (product, store) pairs
// ---------------------------------------------------------------------------

const WATCH_NOW = new Date('2026-09-28T03:00:00.000Z').getTime();
const WATCH_NOW_ISO = new Date(WATCH_NOW).toISOString();
const LINK = 'https://uline.example/p/gloves';

interface WatchRow {
  id: string;
  organization_id: string;
  canonical_item_id: string | null;
  inventory_item_id: string | null;
  vendor_id: string;
  last_attempt_at: string | null;
}
interface StockDbRow {
  id: string;
  organization_id: string;
  canonical_item_id: string | null;
  display_name: string;
  category: string | null;
  created_at: string;
}

const watchRow = (over: Partial<WatchRow> & Pick<WatchRow, 'id'>): WatchRow => ({
  organization_id: 'org-a',
  canonical_item_id: 'c-gloves',
  inventory_item_id: null,
  vendor_id: 'v-uline',
  last_attempt_at: null,
  ...over,
});
const stockRow = (over: Partial<StockDbRow> & Pick<StockDbRow, 'id'>): StockDbRow => ({
  organization_id: 'org-a',
  canonical_item_id: 'c-gloves',
  display_name: 'Nitrile gloves',
  category: 'PPE',
  created_at: '2026-01-01T00:00:00.000Z',
  ...over,
});

const NO_PAGES: Record<string, unknown[][]> = {};

/**
 * Records every read's filters, every insert statement, and every update with
 * its filters, so a test can assert what the sweep asked for and what it wrote.
 */
function makeWatchSb({
  watches = [] as WatchRow[],
  vendors = [{ id: 'v-uline', name: 'Uline', website: 'https://uline.example' }] as {
    id: string;
    name: string;
    website: string | null;
  }[],
  stock = [] as StockDbRow[],
  prices = [] as { id?: string; vendor_id: string; inventory_item_id: string }[],
  /** Serve a table's reads page by page, in order, instead of all at once. */
  pages = NO_PAGES,
  insertError = null as { message: string } | null,
  /** Fail any insert statement carrying this stock row; a statement fails whole. */
  failInsertFor = null as string | null,
} = {}) {
  /** Rows that committed. */
  const inserts: Record<string, unknown>[] = [];
  /** Every insert statement sent, committed or not. */
  const insertStatements: Record<string, unknown>[][] = [];
  const updates: { patch: Record<string, unknown>; filters: [string, string, unknown][] }[] = [];
  const reads: { table: string; calls: [string, unknown[]][] }[] = [];
  const data: Record<string, unknown[]> = {
    price_watches: watches,
    vendors,
    inventory_items: stock,
    vendor_prices: prices,
  };
  const served: Record<string, number> = {};
  const from = vi.fn((table: string) => {
    const calls: [string, unknown[]][] = [];
    reads.push({ table, calls });
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'not', 'in', 'or', 'order', 'limit', 'gt']) {
      chain[m] = (...args: unknown[]) => {
        calls.push([m, args]);
        return chain;
      };
    }
    chain.insert = (rows: Record<string, unknown> | Record<string, unknown>[]) => {
      const statement = Array.isArray(rows) ? rows : [rows];
      insertStatements.push(statement);
      const failed =
        failInsertFor !== null && statement.some((r) => r.inventory_item_id === failInsertFor);
      const error = insertError ?? (failed ? { message: 'insert failed' } : null);
      if (!error) inserts.push(...statement);
      return Promise.resolve({ error });
    };
    chain.update = (patch: Record<string, unknown>) => {
      const update = { patch, filters: [] as [string, string, unknown][] };
      updates.push(update);
      const filtered: Record<string, unknown> = {
        eq: (column: string, value: unknown) => {
          update.filters.push(['eq', column, value]);
          return filtered;
        },
        in: (column: string, value: unknown) => {
          update.filters.push(['in', column, value]);
          return filtered;
        },
        then: (resolve: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
      };
      return filtered;
    };
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      let rows = data[table] ?? [];
      const paged = pages[table];
      if (paged) {
        const n = served[table] ?? 0;
        served[table] = n + 1;
        rows = paged[n] ?? [];
      }
      return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
    };
    return chain;
  });
  return { sb: { from } as never, from, inserts, insertStatements, updates, reads };
}

/** Two rooms stock the watched product, and both already hold a Uline price. */
function twoRoomsPricedAtUline() {
  return makeWatchSb({
    watches: [watchRow({ id: 'w1' })],
    stock: [
      stockRow({ id: 'i-b', created_at: '2026-02-01T00:00:00.000Z' }),
      stockRow({ id: 'i-a', created_at: '2026-01-01T00:00:00.000Z' }),
    ],
    prices: [
      { vendor_id: 'v-uline', inventory_item_id: 'i-a' },
      { vendor_id: 'v-uline', inventory_item_id: 'i-b' },
    ],
  });
}

const watchedOpts = (research: ResearchPriceFn) => ({
  research,
  signal: new AbortController().signal,
  hasCredit: () => Promise.resolve(true),
  _now: WATCH_NOW,
});

describe('refreshWatchedPrices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('asks only for due, watched pairs of live workspaces, oldest first and bounded', async () => {
    const db = makeWatchSb();
    const result = await refreshWatchedPrices(db.sb, watchedOpts(vi.fn()));
    expect(result).toEqual({ checked: 0, succeeded: 0, failed: 0, switchedOff: 0, capped: false });
    // Nothing due → one read and nothing else.
    expect(db.from).toHaveBeenCalledTimes(1);
    const read = db.reads[0]!;
    expect(read.table).toBe('price_watches');
    expect(read.calls).toEqual([
      [
        'select',
        [
          'id, organization_id, canonical_item_id, inventory_item_id, vendor_id, last_attempt_at, organizations!inner(deleted_at)',
        ],
      ],
      ['eq', ['watching', true]],
      ['is', ['organizations.deleted_at', null]],
      ['or', ['last_attempt_at.is.null,last_attempt_at.lt.2026-09-22T03:00:00.000Z']],
      ['order', ['last_attempt_at', { ascending: true, nullsFirst: true }]],
      ['limit', [100]],
    ]);
  });

  it('researches the store once, skips the pre-filter, and writes the price to every room holding one', async () => {
    const db = twoRoomsPricedAtUline();
    const research = vi
      .fn<ResearchPriceFn>()
      .mockResolvedValue(found({ ...freshOffer(), sourceUrl: LINK }, 31_000));

    const opts = watchedOpts(research);
    const result = await refreshWatchedPrices(db.sb, opts);

    expect(result).toEqual({ checked: 1, succeeded: 1, failed: 0, switchedOff: 0, capped: false });
    expect(research).toHaveBeenCalledOnce();
    expect(research).toHaveBeenCalledWith(
      { displayName: 'Nitrile gloves', category: 'PPE', identifiers: [] },
      { name: 'Uline', website: 'https://uline.example' },
      { orgId: 'org-a', sb: db.sb },
      opts.signal,
    );
    // A person chose this store for this product; the "likely to carry it"
    // guess is not asked again.
    expect(mocks.prefilter).not.toHaveBeenCalled();
    // One statement for both rooms, so no room can be left on the old price.
    expect(db.insertStatements).toHaveLength(1);
    expect(db.inserts.map((r) => r.inventory_item_id)).toEqual(['i-a', 'i-b']);
    expect(db.inserts[0]).toMatchObject({
      organization_id: 'org-a',
      vendor_id: 'v-uline',
      unit_price: 5.99,
      source: LINK,
      is_current: true,
    });
    expect(db.updates).toEqual([
      {
        patch: {
          last_attempt_at: WATCH_NOW_ISO,
          last_success_at: WATCH_NOW_ISO,
          last_failure_reason: null,
          last_check_cost_micros: 31_000,
        },
        filters: [
          ['eq', 'id', 'w1'],
          ['eq', 'organization_id', 'org-a'],
        ],
      },
    ]);
  });

  it('records "not found" with its cost, and leaves the old price alone, when the store shows none', async () => {
    const db = twoRoomsPricedAtUline();
    const research = vi.fn<ResearchPriceFn>().mockResolvedValue(found(null, 28_000));

    const result = await refreshWatchedPrices(db.sb, watchedOpts(research));

    expect(result).toMatchObject({ checked: 1, succeeded: 0, failed: 1 });
    expect(db.inserts).toEqual([]);
    expect(db.updates[0]?.patch).toEqual({
      last_attempt_at: WATCH_NOW_ISO,
      last_failure_reason: 'not_found',
      last_check_cost_micros: 28_000,
    });
  });

  it('treats a price with no product link as not found, since it could never be shown', async () => {
    const db = twoRoomsPricedAtUline();
    const research = vi.fn<ResearchPriceFn>().mockResolvedValue(found(freshOffer(), 30_000));

    await refreshWatchedPrices(db.sb, watchedOpts(research));

    expect(db.inserts).toEqual([]);
    expect(db.updates[0]?.patch.last_failure_reason).toBe('not_found');
  });

  it('records an error, with no cost, when the research call throws', async () => {
    const db = twoRoomsPricedAtUline();
    const research = vi.fn<ResearchPriceFn>().mockRejectedValue(new Error('timeout'));

    const result = await refreshWatchedPrices(db.sb, watchedOpts(research));

    expect(result).toMatchObject({ checked: 1, failed: 1 });
    expect(db.inserts).toEqual([]);
    expect(db.updates[0]?.patch).toEqual({
      last_attempt_at: WATCH_NOW_ISO,
      last_failure_reason: 'error',
    });
  });

  it('records an error when the price cannot be written', async () => {
    const db = makeWatchSb({
      watches: [watchRow({ id: 'w1' })],
      stock: [stockRow({ id: 'i-a' })],
      insertError: { message: 'insert failed' },
    });
    const research = vi
      .fn<ResearchPriceFn>()
      .mockResolvedValue(found({ ...freshOffer(), sourceUrl: LINK }, 30_000));

    await refreshWatchedPrices(db.sb, watchedOpts(research));

    expect(db.updates[0]?.patch).toMatchObject({
      last_failure_reason: 'error',
      last_check_cost_micros: 30_000,
    });
  });

  it('writes no room when the write fails for one, so every room keeps the old price', async () => {
    const db = makeWatchSb({
      watches: [watchRow({ id: 'w1' })],
      stock: [
        stockRow({ id: 'i-a', created_at: '2026-01-01T00:00:00.000Z' }),
        stockRow({ id: 'i-b', created_at: '2026-02-01T00:00:00.000Z' }),
      ],
      prices: [
        { vendor_id: 'v-uline', inventory_item_id: 'i-a' },
        { vendor_id: 'v-uline', inventory_item_id: 'i-b' },
      ],
      failInsertFor: 'i-b',
    });
    const research = vi
      .fn<ResearchPriceFn>()
      .mockResolvedValue(found({ ...freshOffer(), sourceUrl: LINK }, 30_000));

    const result = await refreshWatchedPrices(db.sb, watchedOpts(research));

    expect(result).toMatchObject({ checked: 1, succeeded: 0, failed: 1 });
    expect(db.insertStatements.map((rows) => rows.map((r) => r.inventory_item_id))).toEqual([
      ['i-a', 'i-b'],
    ]);
    expect(db.inserts).toEqual([]);
    expect(db.updates[0]?.patch).toMatchObject({ last_failure_reason: 'error' });
  });

  it('skips research once a workspace is out of AI credit, and says so on every pair', async () => {
    const storeIds = ['v-1', 'v-2', 'v-3', 'v-4', 'v-5'];
    const db = makeWatchSb({
      watches: storeIds.map((id, i) => watchRow({ id: `w${i}`, vendor_id: id })),
      vendors: storeIds.map((id) => ({ id, name: `Store ${id}`, website: null })),
      stock: [stockRow({ id: 'i-a' })],
    });
    const research = vi.fn<ResearchPriceFn>();
    const hasCredit = vi.fn(() => Promise.resolve(false));

    const result = await refreshWatchedPrices(db.sb, { ...watchedOpts(research), hasCredit });

    expect(research).not.toHaveBeenCalled();
    expect(result).toMatchObject({ checked: 5, failed: 5 });
    expect(db.updates.map((u) => u.patch.last_failure_reason)).toEqual(
      Array(5).fill('credit_exhausted'),
    );
    // Latched: the four checks already in flight each asked, but once one
    // answered "out", the fifth costs a boolean instead of a balance read.
    expect(hasCredit.mock.calls.length).toBeLessThan(5);
  });

  it('switches off a watch whose product is no longer stocked', async () => {
    const db = makeWatchSb({
      watches: [watchRow({ id: 'w-gone', canonical_item_id: 'c-removed' })],
      stock: [],
    });
    const research = vi.fn<ResearchPriceFn>();

    const result = await refreshWatchedPrices(db.sb, watchedOpts(research));

    expect(result).toMatchObject({ checked: 0, switchedOff: 1 });
    expect(research).not.toHaveBeenCalled();
    expect(db.updates).toEqual([
      { patch: { watching: false }, filters: [['in', 'id', ['w-gone']]] },
    ]);
  });

  it('starts no check once the run is out of time, and says it stopped early', async () => {
    const db = twoRoomsPricedAtUline();
    const research = vi.fn<ResearchPriceFn>();

    const result = await refreshWatchedPrices(db.sb, {
      ...watchedOpts(research),
      signal: AbortSignal.abort(),
    });

    expect(result).toMatchObject({ checked: 0, capped: true });
    expect(research).not.toHaveBeenCalled();
    expect(db.updates).toEqual([]);
  });

  it('cuts off a check still running at the hard stop, and records no attempt so the pair stays due', async () => {
    const db = makeWatchSb({
      watches: [
        watchRow({ id: 'w-quick', vendor_id: 'v-1' }),
        watchRow({ id: 'w-slow', vendor_id: 'v-2' }),
      ],
      vendors: [
        { id: 'v-1', name: 'Quick store', website: null },
        { id: 'v-2', name: 'Slow store', website: null },
      ],
      stock: [stockRow({ id: 'i-a' })],
    });
    const stop = new AbortController();
    const research = vi.fn<ResearchPriceFn>((_item, vendor, _meter, signal) => {
      if (vendor.name === 'Quick store') return Promise.resolve(found(null, 20_000));
      return new Promise<ResearchResult>((_resolve, reject) => {
        if (!signal) {
          reject(new Error('the check was given no hard stop'));
          return;
        }
        signal.addEventListener('abort', () => reject(new Error('Request was aborted.')));
        // The watched budget runs out while this check is still searching.
        setTimeout(() => stop.abort(), 0);
      });
    });

    const result = await refreshWatchedPrices(db.sb, {
      ...watchedOpts(research),
      signal: stop.signal,
    });

    expect(research).toHaveBeenCalledTimes(2);
    // The finished check is recorded; the cut-off one is not an attempt.
    expect(result).toEqual({ checked: 1, succeeded: 0, failed: 1, switchedOff: 0, capped: true });
    expect(db.updates).toEqual([
      {
        patch: {
          last_attempt_at: WATCH_NOW_ISO,
          last_failure_reason: 'not_found',
          last_check_cost_micros: 20_000,
        },
        filters: [
          ['eq', 'id', 'w-quick'],
          ['eq', 'organization_id', 'org-a'],
        ],
      },
    ]);
  });

  it('reads every page of the watched stock, so a product past the first page is not switched off', async () => {
    const masks = Array.from({ length: 500 }, (_, n) =>
      stockRow({
        id: `h${String(n).padStart(4, '0')}`,
        canonical_item_id: 'c-masks',
        display_name: 'Face masks',
      }),
    );
    const db = makeWatchSb({
      watches: [
        watchRow({ id: 'w-masks', canonical_item_id: 'c-masks' }),
        watchRow({ id: 'w-gloves' }),
      ],
      pages: { inventory_items: [masks, [stockRow({ id: 'i-gloves' })]] },
    });
    const research = vi.fn<ResearchPriceFn>().mockResolvedValue(found(null, 1));

    const result = await refreshWatchedPrices(db.sb, watchedOpts(research));

    expect(result).toMatchObject({ checked: 2, switchedOff: 0 });
    expect(db.updates.some((u) => u.patch.watching === false)).toBe(false);
    expect(research.mock.calls.map(([item]) => item.displayName).sort()).toEqual([
      'Face masks',
      'Nitrile gloves',
    ]);
    const stockPages = db.reads.filter((r) => r.table === 'inventory_items');
    expect(stockPages).toHaveLength(2);
    expect(stockPages[0]!.calls).toEqual(
      expect.arrayContaining([
        ['order', ['id', { ascending: true }]],
        ['limit', [500]],
      ]),
    );
    expect(stockPages[0]!.calls.some(([m]) => m === 'gt')).toBe(false);
    expect(stockPages[1]!.calls).toContainEqual(['gt', ['id', 'h0499']]);
  });

  it('reads every page of current prices, so a room holding the store price past the first page gets the new one', async () => {
    const otherStores = Array.from({ length: 500 }, (_, n) => ({
      id: `p${String(n).padStart(4, '0')}`,
      vendor_id: 'v-other',
      inventory_item_id: 'i-a',
    }));
    const db = makeWatchSb({
      watches: [watchRow({ id: 'w1' })],
      stock: [
        stockRow({ id: 'i-a', created_at: '2026-01-01T00:00:00.000Z' }),
        stockRow({ id: 'i-b', created_at: '2026-02-01T00:00:00.000Z' }),
      ],
      pages: {
        vendor_prices: [
          otherStores,
          [{ id: 'p0500', vendor_id: 'v-uline', inventory_item_id: 'i-b' }],
        ],
      },
    });
    const research = vi
      .fn<ResearchPriceFn>()
      .mockResolvedValue(found({ ...freshOffer(), sourceUrl: LINK }, 30_000));

    await refreshWatchedPrices(db.sb, watchedOpts(research));

    // i-b already holds Uline's price (on the second page), so it — not the
    // oldest row — takes the new one.
    expect(db.inserts.map((r) => r.inventory_item_id)).toEqual(['i-b']);
    const pricePages = db.reads.filter((r) => r.table === 'vendor_prices' && r.calls.length > 0);
    expect(pricePages[1]?.calls).toContainEqual(['gt', ['id', 'p0499']]);
  });

  it('reads only the watched products, in the watching workspaces', async () => {
    const db = makeWatchSb({
      watches: [
        watchRow({ id: 'w1' }),
        watchRow({ id: 'w2', canonical_item_id: null, inventory_item_id: 'i-solo' }),
      ],
      stock: [stockRow({ id: 'i-a' }), stockRow({ id: 'i-solo', canonical_item_id: null })],
    });
    const research = vi.fn<ResearchPriceFn>().mockResolvedValue(found(null, 1));

    await refreshWatchedPrices(db.sb, watchedOpts(research));

    const stockReads = db.reads.filter((r) => r.table === 'inventory_items');
    expect(stockReads.map((r) => r.calls.filter(([m]) => m !== 'select'))).toEqual([
      [
        ['in', ['canonical_item_id', ['c-gloves']]],
        ['in', ['organization_id', ['org-a']]],
        ['is', ['removed_at', null]],
        ['order', ['id', { ascending: true }]],
        ['limit', [500]],
      ],
      [
        ['in', ['id', ['i-solo']]],
        ['is', ['removed_at', null]],
      ],
    ]);
    const priceRead = db.reads.find((r) => r.table === 'vendor_prices')!;
    expect(priceRead.calls.filter(([m]) => m !== 'select')).toEqual([
      ['eq', ['is_current', true]],
      ['in', ['vendor_id', ['v-uline']]],
      ['in', ['inventory_item_id', ['i-a', 'i-solo']]],
      ['order', ['id', { ascending: true }]],
      ['limit', [500]],
    ]);
  });
});
