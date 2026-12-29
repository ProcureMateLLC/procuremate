import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isZincTestMode: vi.fn(),
  loadConnections: vi.fn(),
  loadShipToOptions: vi.fn(),
  orderingEnabled: vi.fn(),
}));

vi.mock('@/lib/ordering/config', () => ({
  isZincTestMode: mocks.isZincTestMode,
  orderingEnabled: mocks.orderingEnabled,
}));
vi.mock('@/lib/ordering/connections-load', () => ({ loadConnections: mocks.loadConnections }));
vi.mock('@/lib/ordering/ship-to-load', () => ({ loadShipToOptions: mocks.loadShipToOptions }));

import { loadMobileOrderingContext, loadMobileRetailerOrders } from '../ordering-load';

const NOW = new Date('2026-09-23T12:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.orderingEnabled.mockReturnValue(true);
  mocks.isZincTestMode.mockReturnValue(false);
  mocks.loadShipToOptions.mockResolvedValue([]);
  mocks.loadConnections.mockResolvedValue([]);
});

describe('loadMobileOrderingContext', () => {
  it('reads nothing when ordering is not set up, and says it is closed', async () => {
    mocks.orderingEnabled.mockReturnValue(false);
    const sb = { from: vi.fn() };

    await expect(loadMobileOrderingContext(sb as never, 'org-1')).resolves.toEqual({
      open: false,
      testMode: false,
      buildings: [],
      stores: [],
    });
    expect(mocks.loadShipToOptions).not.toHaveBeenCalled();
    expect(mocks.loadConnections).not.toHaveBeenCalled();
    expect(sb.from).not.toHaveBeenCalled();
  });

  it('reads the buildings and connections the web cart reads', async () => {
    mocks.isZincTestMode.mockReturnValue(true);
    mocks.loadShipToOptions.mockResolvedValue([
      {
        locationId: 'loc-1',
        name: 'Main building',
        complete: false,
        shipTo: null,
        draft: {},
      },
    ]);
    mocks.loadConnections.mockResolvedValue([
      {
        id: 'c-1',
        provider: 'zinc',
        retailer: 'amazon',
        externalRef: null,
        status: 'active',
        lastVerifiedAt: null,
      },
    ]);
    const sb = { from: vi.fn() };

    await expect(loadMobileOrderingContext(sb as never, 'org-1')).resolves.toEqual({
      open: true,
      testMode: true,
      buildings: [{ locationId: 'loc-1', name: 'Main building', address: null }],
      stores: [{ retailer: 'amazon', label: 'Amazon' }],
    });
    expect(mocks.loadShipToOptions).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.loadConnections).toHaveBeenCalledWith(sb, 'org-1');
  });
});

function ordersSb(result: { data: unknown[] | null; error: { message: string } | null }) {
  const calls: [string, ...unknown[]][] = [];
  const chain = {
    select: (...args: unknown[]) => {
      calls.push(['select', ...args]);
      return chain;
    },
    eq: (...args: unknown[]) => {
      calls.push(['eq', ...args]);
      return chain;
    },
    is: (...args: unknown[]) => {
      calls.push(['is', ...args]);
      return chain;
    },
    gte: (...args: unknown[]) => {
      calls.push(['gte', ...args]);
      return chain;
    },
    order: (...args: unknown[]) => {
      calls.push(['order', ...args]);
      return chain;
    },
    limit: (...args: unknown[]) => {
      calls.push(['limit', ...args]);
      return Promise.resolve(result);
    },
  };
  const sb = {
    from: vi.fn((table: string) => {
      calls.push(['from', table]);
      return chain;
    }),
  };
  return { sb, calls };
}

const unconfirmed = (placedAt: string) => ({
  id: 'order-1',
  retailer: 'amazon',
  status: 'placing',
  placed_at: placedAt,
  max_price_cents: 3253,
  error: null,
  retailer_order_lines: [
    {
      line_position: 1,
      quantity: 2,
      pack_size: 24,
      inventory_items: { display_name: 'Gloves' },
    },
  ],
});

describe('loadMobileRetailerOrders', () => {
  it('reads the last 30 days of this workspace’s orders no store has confirmed', async () => {
    const { sb, calls } = ordersSb({
      data: [unconfirmed('2026-09-23T11:58:00.000Z')],
      error: null,
    });

    await expect(loadMobileRetailerOrders(sb as never, 'org-1', NOW)).resolves.toEqual({
      orders: [
        {
          id: 'order-1',
          storeLabel: 'Amazon',
          state: 'awaiting_confirmation',
          requestedAt: '2026-09-23T11:58:00.000Z',
          maxPriceCents: 3253,
          lines: [{ productName: 'Gloves', packs: 2, packSize: 24 }],
        },
      ],
    });
    expect(calls).toEqual([
      ['from', 'retailer_orders'],
      [
        'select',
        'id, retailer, status, placed_at, max_price_cents, error, retailer_order_lines(line_position, quantity, pack_size, inventory_items(display_name))',
      ],
      ['eq', 'organization_id', 'org-1'],
      ['is', 'provider_order_id', null],
      ['gte', 'placed_at', '2026-08-24T12:00:00.000Z'],
      ['order', 'placed_at', { ascending: false }],
      ['limit', 20],
    ]);
  });

  it('judges how long an order has waited by the request’s clock', async () => {
    const { sb } = ordersSb({ data: [unconfirmed('2026-09-23T11:45:00.000Z')], error: null });
    const { orders } = await loadMobileRetailerOrders(sb as never, 'org-1', NOW);
    expect(orders[0]?.state).toBe('not_confirmed');
  });

  it('fails when the read fails', async () => {
    const { sb } = ordersSb({ data: null, error: { message: 'db down' } });
    await expect(loadMobileRetailerOrders(sb as never, 'org-1', NOW)).rejects.toThrow('db down');
  });
});
