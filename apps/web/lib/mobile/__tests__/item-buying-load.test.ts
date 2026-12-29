import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';

const mocks = vi.hoisted(() => ({
  buildMobileItemBuying: vi.fn(),
  buildMobileStoreComparison: vi.fn(),
  hasCapability: vi.fn(),
  loadItemDaysOfStockLeft: vi.fn(),
  loadItemReorderBy: vi.fn(),
  loadItemIntelligenceV1: vi.fn(),
  loadOpenOrders: vi.fn(),
  loadPriceMetrics: vi.fn(),
  loadProductRoomRecords: vi.fn(),
  loadStoreComparison: vi.fn(),
  loadWatchedStores: vi.fn(),
}));

vi.mock('../item-buying', () => ({
  buildMobileItemBuying: mocks.buildMobileItemBuying,
  buildMobileStoreComparison: mocks.buildMobileStoreComparison,
}));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
vi.mock('@/lib/buy-agent/price-metrics-load', () => ({
  loadPriceMetrics: mocks.loadPriceMetrics,
}));
vi.mock('@/lib/buy-agent/reorder-by-load', () => ({
  loadItemDaysOfStockLeft: mocks.loadItemDaysOfStockLeft,
  loadItemReorderBy: mocks.loadItemReorderBy,
}));
vi.mock('@/lib/inventory/item-intelligence-load', () => ({
  loadItemIntelligenceV1: mocks.loadItemIntelligenceV1,
}));
vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadProductRoomRecords: mocks.loadProductRoomRecords,
}));
vi.mock('@/lib/buy/compare-stores-load', () => ({
  loadStoreComparison: mocks.loadStoreComparison,
}));
vi.mock('@/lib/ordering/orders-load', () => ({ loadOpenOrders: mocks.loadOpenOrders }));
vi.mock('@/lib/pricing/watched-stores-load', () => ({
  loadWatchedStores: mocks.loadWatchedStores,
}));

import { loadMobileItemBuying, loadMobileItemOffers } from '../item-buying-load';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-09-23T12:00:00.000Z');
const MANAGER = { organizationId: 'org-1', userId: 'user-1', role: 'manager' as const };

interface ItemQuery {
  table: string;
  columns: string;
  filters: [string, string, unknown][];
}

function fakeSb(item: Record<string, unknown> | null, error: { message: string } | null = null) {
  const queries: ItemQuery[] = [];
  const sb = {
    from: vi.fn((table: string) => {
      const query: ItemQuery = { table, columns: '', filters: [] };
      queries.push(query);
      const chain = {
        select: (columns: string) => {
          query.columns = columns;
          return chain;
        },
        eq: (column: string, value: unknown) => {
          query.filters.push(['eq', column, value]);
          return chain;
        },
        is: (column: string, value: unknown) => {
          query.filters.push(['is', column, value]);
          return chain;
        },
        maybeSingle: () => Promise.resolve({ data: item, error }),
      };
      return chain;
    }),
  };
  return { sb, queries };
}

const ITEM = { id: ITEM_ID, display_name: 'Nitrile gloves', unit: 'box', category: 'medical' };

const record = (over: Partial<ProductRoomRecord> = {}): ProductRoomRecord => ({
  productKey: 'canon-1',
  productName: 'Nitrile gloves',
  itemId: ITEM_ID,
  buildingId: 'b-1',
  buildingName: 'Main building',
  roomId: 'r-1',
  roomName: 'Supply room',
  onhand: 2,
  par: 50,
  parExplicit: true,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadProductRoomRecords.mockResolvedValue([record()]);
  mocks.loadItemReorderBy.mockResolvedValue({ status: 'insufficient_history' });
  mocks.loadPriceMetrics.mockResolvedValue({ sampleSize: 0 });
  mocks.loadWatchedStores.mockResolvedValue({
    stores: [],
    hiddenWatchedVendorIds: [],
    checkCostMicros: null,
  });
  mocks.hasCapability.mockResolvedValue(true);
  mocks.buildMobileItemBuying.mockReturnValue({ built: 'buying' });
  mocks.loadStoreComparison.mockResolvedValue({ rows: [], notes: [] });
  mocks.loadItemDaysOfStockLeft.mockResolvedValue(9);
  mocks.buildMobileStoreComparison.mockReturnValue({ built: 'offers' });
  mocks.loadOpenOrders.mockResolvedValue([]);
});

describe('loadMobileItemBuying', () => {
  it('reuses the C09 reader for exact identity with purchases, while preserving the existing view and viewer', async () => {
    const { cableIntelligence, CABLE_RECORD } = await import('@/tests/fixtures/item-intelligence');
    const answer = cableIntelligence();
    const { sb } = fakeSb({ ...ITEM, id: CABLE_RECORD.itemId });
    mocks.loadProductRoomRecords.mockResolvedValue([CABLE_RECORD]);
    mocks.loadItemIntelligenceV1.mockResolvedValue(answer);
    const viewer = { ...MANAGER, organizationId: answer.scope.organizationId };
    await loadMobileItemBuying(sb as never, viewer, CABLE_RECORD.itemId, NOW);
    expect(mocks.loadItemReorderBy).not.toHaveBeenCalled();
    expect(mocks.loadItemIntelligenceV1).toHaveBeenCalledWith(sb, viewer.organizationId, {
      itemId: CABLE_RECORD.itemId,
      category: 'medical',
      records: [CABLE_RECORD],
      now: NOW,
      includePurchases: true,
    });
    expect(mocks.buildMobileItemBuying).toHaveBeenCalledWith(
      expect.objectContaining({
        intelligence: answer,
        reorderBy: answer.reorder.plan,
        unit: 'box',
      }),
    );
    mocks.loadItemIntelligenceV1.mockRejectedValue(new Error('purchase read unavailable'));
    await expect(
      loadMobileItemBuying(sb as never, viewer, CABLE_RECORD.itemId, NOW),
    ).rejects.toThrow('purchase read unavailable');
  });
  it('answers null for an item outside the workspace, without reading anything else', async () => {
    const { sb, queries } = fakeSb(null);

    await expect(loadMobileItemBuying(sb as never, MANAGER, ITEM_ID, NOW)).resolves.toBeNull();

    expect(queries).toEqual([
      {
        table: 'inventory_items',
        columns: 'id, display_name, unit, category',
        filters: [
          ['eq', 'organization_id', 'org-1'],
          ['eq', 'id', ITEM_ID],
          ['is', 'removed_at', null],
        ],
      },
    ]);
    expect(mocks.loadProductRoomRecords).not.toHaveBeenCalled();
    expect(mocks.loadPriceMetrics).not.toHaveBeenCalled();
    expect(mocks.loadWatchedStores).not.toHaveBeenCalled();
  });

  it('reads the web item page’s sources for this item and words them once', async () => {
    const { sb } = fakeSb(ITEM);
    const records = [record()];
    mocks.loadProductRoomRecords.mockResolvedValue(records);

    await expect(loadMobileItemBuying(sb as never, MANAGER, ITEM_ID, NOW)).resolves.toEqual({
      built: 'buying',
    });

    expect(mocks.loadItemReorderBy).toHaveBeenCalledWith(sb, 'org-1', {
      itemId: ITEM_ID,
      category: 'medical',
      records,
      now: NOW,
    });
    expect(mocks.loadPriceMetrics).toHaveBeenCalledWith(sb, 'org-1', ITEM_ID, NOW);
    expect(mocks.loadWatchedStores).toHaveBeenCalledWith(
      sb,
      'org-1',
      ITEM_ID,
      '2026-09-23T12:00:00.000Z',
    );
    expect(mocks.hasCapability).toHaveBeenCalledWith(sb, 'user-1', 'vendor.manage');
    expect(mocks.buildMobileItemBuying).toHaveBeenCalledWith({
      unit: 'box',
      metrics: { sampleSize: 0 },
      reorderBy: { status: 'insufficient_history' },
      stores: { stores: [], hiddenWatchedVendorIds: [], checkCostMicros: null },
      canWatch: true,
      now: '2026-09-23T12:00:00.000Z',
    });
  });

  it('never offers staff the watched-store controls', async () => {
    const { sb } = fakeSb(ITEM);

    await loadMobileItemBuying(sb as never, { ...MANAGER, role: 'staff' }, ITEM_ID, NOW);

    expect(mocks.hasCapability).not.toHaveBeenCalled();
    expect(mocks.buildMobileItemBuying).toHaveBeenCalledWith(
      expect.objectContaining({ canWatch: false }),
    );
  });

  it('offers them only with the vendor capability', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.hasCapability.mockResolvedValue(false);

    await loadMobileItemBuying(sb as never, MANAGER, ITEM_ID, NOW);

    expect(mocks.buildMobileItemBuying).toHaveBeenCalledWith(
      expect.objectContaining({ canWatch: false }),
    );
  });

  it('answers null when the item leaves the workspace between reads', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.loadWatchedStores.mockResolvedValue(null);

    await expect(loadMobileItemBuying(sb as never, MANAGER, ITEM_ID, NOW)).resolves.toBeNull();
    expect(mocks.buildMobileItemBuying).not.toHaveBeenCalled();
  });

  // A failure is an error the phone can retry — never "no history" for a read
  // that did not happen.
  it('fails the request when any source fails', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.loadPriceMetrics.mockRejectedValue(new Error('history unavailable'));

    await expect(loadMobileItemBuying(sb as never, MANAGER, ITEM_ID, NOW)).rejects.toThrow(
      'history unavailable',
    );
  });

  it('fails when the item read fails', async () => {
    const { sb } = fakeSb(null, { message: 'db down' });
    await expect(loadMobileItemBuying(sb as never, MANAGER, ITEM_ID, NOW)).rejects.toThrow(
      'db down',
    );
  });
});

describe('loadMobileItemOffers', () => {
  it('answers null for an item outside the workspace, without comparing stores', async () => {
    const { sb } = fakeSb(null);

    await expect(loadMobileItemOffers(sb as never, MANAGER, ITEM_ID, NOW)).resolves.toBeNull();
    expect(mocks.loadProductRoomRecords).not.toHaveBeenCalled();
    expect(mocks.loadStoreComparison).not.toHaveBeenCalled();
  });

  it('compares stores for this viewer, marking "too late" against the item’s days left', async () => {
    const { sb } = fakeSb(ITEM);
    const records = [record()];
    mocks.loadProductRoomRecords.mockResolvedValue(records);

    await expect(loadMobileItemOffers(sb as never, MANAGER, ITEM_ID, NOW)).resolves.toEqual({
      built: 'offers',
    });

    const [calledWith, request] = mocks.loadStoreComparison.mock.calls[0] as [
      unknown,
      {
        organizationId: string;
        itemId: string;
        viewer: unknown;
        now: string;
        daysOfStockLeft: () => Promise<number | null>;
      },
    ];
    expect(calledWith).toBe(sb);
    expect(request).toMatchObject({
      organizationId: 'org-1',
      itemId: ITEM_ID,
      viewer: { userId: 'user-1', role: 'manager' },
      now: '2026-09-23T12:00:00.000Z',
    });
    // Asked lazily, on the records already read — the org is not read twice.
    expect(mocks.loadItemDaysOfStockLeft).not.toHaveBeenCalled();
    await expect(request.daysOfStockLeft()).resolves.toBe(9);
    const [, org, daysInput] = mocks.loadItemDaysOfStockLeft.mock.calls[0] as [
      unknown,
      string,
      { itemId: string; now: Date; records: unknown; board: { buys: unknown[] } },
    ];
    expect(org).toBe('org-1');
    expect(daysInput.itemId).toBe(ITEM_ID);
    expect(daysInput.now).toBe(NOW);
    expect(daysInput.records).toBe(records);
    expect(daysInput.board.buys).toHaveLength(1);
    expect(mocks.loadProductRoomRecords).toHaveBeenCalledTimes(1);
  });

  it('drops only "too late" when the days-left read fails, as the web route does', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.loadProductRoomRecords.mockResolvedValue([record()]);
    mocks.loadItemDaysOfStockLeft.mockRejectedValue(new Error('statement timeout'));

    await loadMobileItemOffers(sb as never, MANAGER, ITEM_ID, NOW);
    const [, request] = mocks.loadStoreComparison.mock.calls[0] as [
      unknown,
      { daysOfStockLeft: () => Promise<number | null> },
    ];
    await expect(request.daysOfStockLeft()).resolves.toBeNull();
  });

  it('suggests packs from the building’s shortfall, the engine’s number', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.loadProductRoomRecords.mockResolvedValue([
      record({ onhand: 10, par: 50 }),
      // Another building's row of the same product is not this building's shortfall.
      record({ itemId: 'item-2', buildingId: 'b-2', roomId: 'r-2', onhand: 0, par: 100 }),
    ]);

    await loadMobileItemOffers(sb as never, MANAGER, ITEM_ID, NOW);

    expect(mocks.buildMobileStoreComparison).toHaveBeenCalledWith({
      productName: 'Nitrile gloves',
      comparison: { rows: [], notes: [] },
      shortfallUnits: 40,
      onTheWay: false,
    });
  });

  // The web Buy board's rule, from the same open orders: never order it again.
  it('says when this item already has an order on the way', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.loadOpenOrders.mockResolvedValue([
      { inventoryItemId: 'item-other', expectedQty: 10 },
      { inventoryItemId: ITEM_ID, expectedQty: null },
    ]);

    await loadMobileItemOffers(sb as never, MANAGER, ITEM_ID, NOW);

    expect(mocks.loadOpenOrders).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.buildMobileStoreComparison).toHaveBeenCalledWith(
      expect.objectContaining({ onTheWay: true }),
    );
  });

  it('does not count another item’s order as this one’s', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.loadOpenOrders.mockResolvedValue([{ inventoryItemId: 'item-other', expectedQty: 10 }]);

    await loadMobileItemOffers(sb as never, MANAGER, ITEM_ID, NOW);

    expect(mocks.buildMobileStoreComparison).toHaveBeenCalledWith(
      expect.objectContaining({ onTheWay: false }),
    );
  });

  it('suggests no quantity when the building is not short', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.loadProductRoomRecords.mockResolvedValue([record({ onhand: 60, par: 50 })]);

    await loadMobileItemOffers(sb as never, MANAGER, ITEM_ID, NOW);

    expect(mocks.buildMobileStoreComparison).toHaveBeenCalledWith(
      expect.objectContaining({ shortfallUnits: null }),
    );
  });

  it('fails when the stock read fails, rather than suggesting a quantity it cannot know', async () => {
    const { sb } = fakeSb(ITEM);
    mocks.loadProductRoomRecords.mockRejectedValue(new Error('stock unavailable'));

    await expect(loadMobileItemOffers(sb as never, MANAGER, ITEM_ID, NOW)).rejects.toThrow(
      'stock unavailable',
    );
    expect(mocks.buildMobileStoreComparison).not.toHaveBeenCalled();
  });
});
