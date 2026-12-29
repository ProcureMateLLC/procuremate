import { fakeSupabase } from '../../../tests/helpers/fake-supabase';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureOrder,
  ensureRetailerVendor,
  loadItemsAlreadyOnTheWay,
  loadOpenOrders,
  loadStaleOrders,
  hasUnconfirmedOrders,
  markOrderNotPlaced,
  markOrderFailed,
} from '../orders-load';
import {
  ProviderAuthError,
  ProviderNotConfiguredError,
  ProviderRejectedError,
  ProviderTimeoutError,
} from '../provider';
import type { OrderRequest } from '../provider';
import type { RetailerConnection } from '../connections-load';

const loggerError = vi.fn();
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: (...a: unknown[]) => loggerError(...a),
    debug: vi.fn(),
  },
}));

afterEach(() => vi.clearAllMocks());

const CONNECTION: RetailerConnection = {
  id: 'c-1',
  provider: 'zinc',
  retailer: 'amazon',
  status: 'active',
  lastVerifiedAt: null,
};

const REQUEST: OrderRequest = {
  retailer: 'amazon',
  shipTo: {
    name: 'R',
    line1: '1 St',
    line2: null,
    city: 'BK',
    state: 'NY',
    postalCode: '11218',
    phone: '7185551234',
  },
  lines: [
    {
      recommendationId: 'rec-1',
      inventoryItemId: 'item-1',
      productUrl: 'https://www.amazon.com/dp/B07JGBW826',
      retailerProductId: 'B07JGBW826',
      quantity: 2,
      unitPriceCents: 1760,
    },
  ],
  maxPriceCents: 3696,
  idempotencyKey: 'idem-abc',
};

function sbDouble(opts: { updateError?: { message: string } } = {}) {
  const calls: { updated: boolean; guarded: boolean; patch?: { error?: { code?: string } } } = {
    updated: false,
    guarded: false,
  };
  const sb = {
    from: () => ({
      update: (patch: { error?: { code?: string } }) => {
        calls.updated = true;
        calls.patch = patch;
        return {
          eq: () => ({
            is: (column: string, value: unknown) => {
              calls.guarded = column === 'provider_order_id' && value === null;
              return Promise.resolve({ error: opts.updateError ?? null });
            },
          }),
        };
      },
    }),
  } as never;
  return { sb, calls };
}

describe('ensureOrder', () => {
  const args = { request: REQUEST, connection: CONNECTION };

  it.each(['pending', 'failed'])('retries a %s order without a provider id', async (status) => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ id: 'order-1', status, provider_order_id: null }],
      error: null,
    });
    expect(await ensureOrder({ rpc } as never, args)).toEqual({
      orderId: 'order-1',
      existingPlacement: null,
    });
  });

  it.each(['pending', 'placing', 'placed', 'failed', 'cancelled'])(
    'never resubmits a %s order already accepted by the retailer',
    async (status) => {
      const rpc = vi.fn().mockResolvedValue({
        data: [{ id: 'order-1', status, provider_order_id: 'provider-1' }],
        error: null,
      });
      expect((await ensureOrder({ rpc } as never, args)).existingPlacement).toEqual({
        providerOrderId: 'provider-1',
        status,
      });
    },
  );

  it('propagates a rejected atomic cart without attempting direct writes', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: new Error('invalid: inventory item') });
    await expect(ensureOrder({ rpc } as never, args)).rejects.toThrow('invalid: inventory item');
  });
});

describe('unanswered order reconciliation', () => {
  function queryDouble(data: unknown, error: { message: string } | null = null) {
    const calls: unknown[][] = [];
    const chain = {
      select: (...args: unknown[]) => step('select', args),
      update: (...args: unknown[]) => step('update', args),
      eq: (...args: unknown[]) => step('eq', args),
      is: (...args: unknown[]) => step('is', args),
      or: (...args: unknown[]) => step('or', args),
      in: (...args: unknown[]) => step('in', args),
      lt: (...args: unknown[]) => step('lt', args),
      order: (...args: unknown[]) => step('order', args),
      limit: (...args: unknown[]) => step('limit', args),
      then: (resolve: (value: { data: unknown; error: { message: string } | null }) => unknown) =>
        Promise.resolve(resolve({ data, error })),
    };
    function step(name: string, args: unknown[]) {
      calls.push([name, ...args]);
      return chain;
    }
    return { sb: { from: () => chain } as never, calls };
  }

  it('checks uncertainty within the org and requested items before limiting results', async () => {
    const { sb, calls } = queryDouble([{ id: 'old-unconfirmed' }]);
    await expect(hasUnconfirmedOrders(sb, 'org-1', ['item-1', 'item-1'])).resolves.toBe(true);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['eq', 'organization_id', 'org-1'],
        ['is', 'provider_order_id', null],
        ['in', 'retailer_order_lines.inventory_item_id', ['item-1']],
        ['or', expect.stringContaining('error->>code.is.null')],
        ['or', expect.stringContaining('already_exists_unresolvable')],
      ]),
    );
    expect(calls.at(-1)).toEqual(['limit', 1]);
    // No date cutoff: a UTC rollover or an extended provider outage cannot
    // release a purchase which may already have reached the store.
    expect(calls.some(([name]) => name === 'lt')).toBe(false);
  });

  it('fails closed when uncertainty cannot be checked', async () => {
    const { sb } = queryDouble(null, { message: 'db down' });
    await expect(hasUnconfirmedOrders(sb, 'org-1', ['item-1'])).rejects.toMatchObject({
      message: 'db down',
    });
  });

  it('selects null-id failed sends as well as pending orders, after the last-write grace window', async () => {
    const { sb, calls } = queryDouble([
      {
        id: 'old',
        organization_id: 'org-1',
        status: 'failed',
        provider_order_id: null,
        idempotency_key: 'key-1',
        updated_at: '2026-09-23T00:00:00Z',
        error: { code: 'already_exists_unresolvable' },
        retailer_order_lines: [],
      },
    ]);
    await expect(loadStaleOrders(sb, '2026-09-23T00:10:00Z', 101)).resolves.toEqual([
      {
        id: 'old',
        organizationId: 'org-1',
        status: 'failed',
        providerOrderId: null,
        idempotencyKey: 'key-1',
        updatedAt: '2026-09-23T00:00:00Z',
        existenceConfirmed: true,
        lines: [],
      },
    ]);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['lt', 'updated_at', '2026-09-23T00:10:00Z'],
        ['or', expect.stringContaining('status.eq.failed,provider_order_id.is.null')],
        ['limit', 101],
      ]),
    );
  });

  it.each([true, false])(
    'only closes the unchanged null-id row (write applied: %s)',
    async (applied) => {
      const { sb, calls } = queryDouble(applied ? [{ id: 'old' }] : []);
      await expect(
        markOrderNotPlaced(sb, {
          id: 'old',
          organizationId: 'org-1',
          status: 'pending',
          providerOrderId: null,
          idempotencyKey: 'key-1',
          updatedAt: '2026-09-23T00:00:00Z',
          existenceConfirmed: false,
          lines: [],
        }),
      ).resolves.toBe(applied);
      expect(calls).toEqual(
        expect.arrayContaining([
          ['eq', 'id', 'old'],
          ['eq', 'updated_at', '2026-09-23T00:00:00Z'],
          ['is', 'provider_order_id', null],
          [
            'update',
            {
              status: 'failed',
              error: {
                code: 'not_placed',
                message: 'The store did not receive this order. You can try again.',
              },
            },
          ],
        ]),
      );
    },
  );
});

describe('markOrderFailed', () => {
  it('never throws, and preserves the provider rejection code', async () => {
    const { sb, calls } = sbDouble({});
    await expect(
      markOrderFailed(sb, 'order-1', new ProviderRejectedError('zinc', 'out_of_stock', 'no stock')),
    ).resolves.toBeUndefined();
    expect(calls.updated).toBe(true);
    expect(calls.guarded).toBe(true);
    expect(calls.patch?.error?.code).toBe('out_of_stock');
  });

  // Only a store's own refusal proves no order exists under the key. A timeout
  // may hide one, and so may an earlier send when a retry's credentials are
  // refused — Zinc checks them before it looks the order up.
  it.each([
    ['a timeout', new ProviderTimeoutError('zinc')],
    ['refused credentials', new ProviderAuthError('zinc', 'Zinc rejected the API key')],
    ['missing credentials', new ProviderNotConfiguredError('zinc')],
  ])('records no code after %s, since an order may still exist', async (_label, err) => {
    const { sb, calls } = sbDouble({});
    await markOrderFailed(sb, 'order-1', err);
    expect(calls.patch?.error?.code).toBeUndefined();
  });

  it('does not throw but LOGS when its own persist fails (no silent stuck row)', async () => {
    const { sb } = sbDouble({ updateError: { message: 'db down' } });
    await expect(markOrderFailed(sb, 'order-1', new Error('x'))).resolves.toBeUndefined();
    expect(loggerError).toHaveBeenCalled();
  });
});

describe('loadOpenOrders', () => {
  const recommendation = (id: string, organization_id = 'org-1') => ({
    id,
    organization_id,
    inventory_item_id: 'item-' + id,
    expected_qty: 20,
    received_qty: null,
    received_at: null,
    cancelled_at: null,
    status: 'purchased',
  });
  it('reads every eligible recommendation and scopes every page to the org', async () => {
    const rows = Array.from({ length: 1101 }, (_, i) => recommendation(String(i).padStart(4, '0')));
    const { sb, queries } = fakeSupabase({
      recommendations: [
        ...rows,
        recommendation('foreign', 'org-2'),
        { ...recommendation('approved'), status: 'approved' },
      ],
      retailer_order_lines: [],
    });
    const orders = await loadOpenOrders(sb, 'org-1', { includeArrivals: true });
    expect(orders).toHaveLength(1101);
    expect(orders[0]).toMatchObject({
      inventoryItemId: 'item-0000',
      expectedQty: 20,
      arrivalAt: null,
    });
    const reads = queries.filter((q) => q.table === 'recommendations');
    expect(reads).toHaveLength(3);
    for (const q of reads) expect(q.calls).toContainEqual(['eq', 'organization_id', 'org-1']);
    for (const q of queries.filter((q) => q.table === 'retailer_order_lines'))
      expect(q.calls).toContainEqual(['eq', 'retailer_orders.organization_id', 'org-1']);
  });
  it('pages split lines and preserves the original arrival date', async () => {
    const lines = Array.from({ length: 1001 }, (_, i) => ({
      id: String(i).padStart(4, '0'),
      retailer_order_id: 'o',
      recommendation_id: 'r',
      inventory_item_id: 'item-r',
      quantity: 1,
      pack_size: 1,
      estimated_delivery: '2026-11-01',
      retailer_orders: { organization_id: 'org-1', status: 'placed' },
    }));
    const { sb, queries } = fakeSupabase({
      recommendations: [{ ...recommendation('r'), expected_qty: 1001 }],
      retailer_order_lines: lines,
    });
    const orders = await loadOpenOrders(sb, 'org-1', { includeArrivals: true });
    expect(orders).toHaveLength(1001);
    expect(orders[0]).toMatchObject({
      expectedQty: 1,
      arrivalAt: '2026-11-01',
      status: 'purchased',
    });
    expect(queries.filter((q) => q.table === 'retailer_order_lines')).toHaveLength(3);
  });
  it.each(['recommendations', 'retailer_order_lines'])(
    'fails honestly when %s cannot be read',
    async (failTable) => {
      const { sb } = fakeSupabase(
        { recommendations: [recommendation('r')], retailer_order_lines: [] },
        { failTable },
      );
      await expect(loadOpenOrders(sb, 'org-1', { includeArrivals: true })).rejects.toMatchObject({
        message: failTable + ' unavailable',
      });
    },
  );
});

describe('ensureRetailerVendor', () => {
  interface VendorRow {
    id: string;
    name: string;
    verify_before_ordering: boolean;
    tier?: number | null;
  }

  /**
   * A vendors table that answers the reads, the insert-if-absent and the
   * tier-if-unset update the helper makes.
   */
  function vendorsTable(seed: VendorRow[]) {
    const rows: VendorRow[] = seed.map((row) => ({ tier: null, ...row }));
    const created: string[] = [];
    const from = vi.fn(() => {
      let wanted: string | null = null;
      const chain: Record<string, (...a: unknown[]) => unknown> = {};
      chain.select = () => chain;
      chain.eq = (column: unknown, value: unknown) => {
        if (column === 'name') wanted = value as string;
        return chain;
      };
      chain.in = (_column: unknown, names: unknown) =>
        Promise.resolve({
          data: rows.filter((row) => (names as string[]).includes(row.name)),
          error: null,
        });
      chain.upsert = (row: unknown) => {
        const { name, tier } = row as { name: string; tier: number };
        if (!rows.some((existing) => existing.name === name)) {
          created.push(name);
          rows.push({ id: `new-${name}`, name, verify_before_ordering: false, tier });
        }
        return Promise.resolve({ error: null });
      };
      chain.update = (patch: unknown) => ({
        eq: (_column: unknown, id: unknown) => ({
          is: () => {
            const row = rows.find((r) => r.id === id);
            if (row && row.tier == null) row.tier = (patch as { tier: number }).tier;
            return Promise.resolve({ error: null });
          },
        }),
      });
      chain.single = () =>
        Promise.resolve({ data: rows.find((row) => row.name === wanted) ?? null, error: null });
      return chain;
    });
    return { sb: { from } as never, created, rows };
  }

  // The savings sweep classifies every vendor with no tier, and a marketplace
  // comes back flagged; a store row the rail uses must not be one of them.
  it('creates the store with its tier, so the savings sweep never reclassifies it', async () => {
    const { sb, rows } = vendorsTable([]);
    await ensureRetailerVendor(sb, 'org-1', 'amazon');
    expect(rows).toEqual([
      expect.objectContaining({ name: 'Amazon', tier: 3, verify_before_ordering: false }),
    ]);
  });

  it('gives an untiered store row it adopts its tier, and leaves a set tier alone', async () => {
    const { sb, rows } = vendorsTable([
      { id: 'v-walmart', name: 'Walmart', verify_before_ordering: false, tier: null },
      { id: 'v-homedepot', name: 'The Home Depot', verify_before_ordering: false, tier: 2 },
    ]);
    await ensureRetailerVendor(sb, 'org-1', 'walmart');
    await ensureRetailerVendor(sb, 'org-1', 'homedepot');
    expect(rows.find((r) => r.id === 'v-walmart')?.tier).toBe(1);
    expect(rows.find((r) => r.id === 'v-homedepot')?.tier).toBe(2);
  });

  it('uses the store’s own row when nothing asks for verification', async () => {
    const { sb, created } = vendorsTable([
      { id: 'v-walmart', name: 'Walmart', verify_before_ordering: false },
    ]);
    await expect(ensureRetailerVendor(sb, 'org-1', 'walmart')).resolves.toEqual({
      id: 'v-walmart',
      name: 'Walmart',
    });
    expect(created).toEqual([]);
  });

  it('never inherits a flagged row: an unflagged domain-named row wins', async () => {
    const { sb, created } = vendorsTable([
      { id: 'v-flagged', name: 'Amazon', verify_before_ordering: true },
      { id: 'v-domain', name: 'amazon.com', verify_before_ordering: false },
    ]);
    await expect(ensureRetailerVendor(sb, 'org-1', 'amazon')).resolves.toEqual({
      id: 'v-domain',
      name: 'amazon.com',
    });
    expect(created).toEqual([]);
  });

  it('creates the store under its domain when its name is taken by a flagged row', async () => {
    const { sb, created } = vendorsTable([
      { id: 'v-flagged', name: 'Amazon', verify_before_ordering: true },
    ]);
    await expect(ensureRetailerVendor(sb, 'org-1', 'amazon')).resolves.toEqual({
      id: 'new-amazon.com',
      name: 'amazon.com',
    });
    expect(created).toEqual(['amazon.com']);
  });

  it('creates the store under its name when it has no row at all', async () => {
    const { sb, created } = vendorsTable([]);
    await expect(ensureRetailerVendor(sb, 'org-1', 'walmart')).resolves.toEqual({
      id: 'new-Walmart',
      name: 'Walmart',
    });
    expect(created).toEqual(['Walmart']);
  });

  it('returns the flagged row, unchanged, when both names are flagged', async () => {
    const { sb, created } = vendorsTable([
      { id: 'v-flagged', name: 'Amazon', verify_before_ordering: true },
      { id: 'v-flagged-domain', name: 'amazon.com', verify_before_ordering: true },
    ]);
    await expect(ensureRetailerVendor(sb, 'org-1', 'amazon')).resolves.toEqual({
      id: 'v-flagged',
      name: 'Amazon',
    });
    expect(created).toEqual([]);
  });
});

describe('loadItemsAlreadyOnTheWay', () => {
  const order = { itemIds: ['item-1', 'item-2'], idempotencyKey: 'key-1' };

  function onTheWayDouble(opts: {
    open: { inventory_item_id: string; expected_qty: number | null }[];
    stored?: { status: string; provider_order_id: string | null } | null;
    storedError?: { message: string };
  }) {
    const calls: unknown[][] = [];
    const from = vi.fn((table: string) => {
      calls.push(['from', table]);
      const chain: Record<string, (...a: unknown[]) => unknown> = {};
      const step =
        (name: string) =>
        (...a: unknown[]) => {
          calls.push([name, ...a]);
          return chain;
        };
      chain.select = step('select');
      chain.eq = step('eq');
      chain.order = step('order');
      chain.limit = step('limit');
      chain.then = (resolve: unknown) =>
        Promise.resolve({ data: opts.open, error: null }).then(resolve as never);
      chain.in = (...a: unknown[]) => {
        calls.push(['in', ...a]);
        if (table === 'recommendations') return chain;
        return Promise.resolve(
          table === 'recommendations'
            ? { data: opts.open, error: null }
            : {
                // Deliberately not in the order's order: the answer follows the order.
                data: [
                  { id: 'item-2', display_name: 'Wipes' },
                  { id: 'item-1', display_name: 'Gloves' },
                ].filter((row) => (a[1] as string[]).includes(row.id)),
                error: null,
              },
        );
      };
      chain.maybeSingle = () =>
        Promise.resolve({ data: opts.stored ?? null, error: opts.storedError ?? null });
      return chain;
    });
    return { sb: { from } as never, from, calls };
  }

  it('names nothing, and reads no order, when nothing in it is on the way', async () => {
    const { sb, from } = onTheWayDouble({
      open: [{ inventory_item_id: 'item-9', expected_qty: 10 }],
    });
    await expect(loadItemsAlreadyOnTheWay(sb, 'org-1', order)).resolves.toEqual([]);
    expect(from).not.toHaveBeenCalledWith('retailer_orders');
  });

  it('names every item in the order already on the way, in the order’s order', async () => {
    const { sb, calls } = onTheWayDouble({
      open: [
        { inventory_item_id: 'item-2', expected_qty: null },
        { inventory_item_id: 'item-1', expected_qty: 48 },
      ],
    });
    await expect(loadItemsAlreadyOnTheWay(sb, 'org-1', order)).resolves.toEqual([
      'Gloves',
      'Wipes',
    ]);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['from', 'retailer_orders'],
        ['select', 'status, provider_order_id'],
        ['eq', 'organization_id', 'org-1'],
        ['eq', 'idempotency_key', 'key-1'],
      ]),
    );
  });

  // Nothing reached the store under this key, so the stock on the way came from
  // another order — and ensureOrder would send this one again.
  it.each([
    ['failed', null],
    ['pending', null],
    ['failed', 'zn_1'],
    ['cancelled', 'zn_1'],
  ])('still refuses when this order is stored %s without a store order', async (status, id) => {
    const { sb } = onTheWayDouble({
      open: [{ inventory_item_id: 'item-1', expected_qty: 48 }],
      stored: { status, provider_order_id: id },
    });
    await expect(loadItemsAlreadyOnTheWay(sb, 'org-1', order)).resolves.toEqual(['Gloves']);
  });

  // The lost-response retry of the order that put the item on the way: the seam
  // answers it "already placed" and sends nothing.
  it.each([
    ['pending', 'zn_1'],
    ['placing', null],
    ['placed', 'zn_1'],
  ])('lets a retry of an order the store has (%s, %s) through', async (status, id) => {
    const { sb } = onTheWayDouble({
      open: [{ inventory_item_id: 'item-1', expected_qty: 48 }],
      stored: { status, provider_order_id: id },
    });
    await expect(loadItemsAlreadyOnTheWay(sb, 'org-1', order)).resolves.toEqual([]);
  });

  it('fails when the order read fails', async () => {
    const { sb } = onTheWayDouble({
      open: [{ inventory_item_id: 'item-1', expected_qty: 48 }],
      storedError: { message: 'db down' },
    });
    await expect(loadItemsAlreadyOnTheWay(sb, 'org-1', order)).rejects.toMatchObject({
      message: 'db down',
    });
  });
});
