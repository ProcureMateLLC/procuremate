import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuantityChange } from '../burn-rate';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';
import type { ShopExtra } from '@/lib/buy/shop-extras-load';
import type { VendorScorecard } from '@/lib/vendor-universe/scorecard';
import { buildReorderBoard } from '@/lib/buy/reorder-board';

const loadEligibleConsumption = vi.hoisted(() => vi.fn());
const loadVendorScorecards = vi.hoisted(() => vi.fn());
const loadShopExtras = vi.hoisted(() => vi.fn());
const loadOpenOrders = vi.hoisted(() => vi.fn());
const loadProductRoomRecords = vi.hoisted(() => vi.fn());
const loadStockAuthoritySnapshots = vi.hoisted(() => vi.fn());
vi.mock('@/lib/inventory/stock-authority-snapshot-load', () => ({ loadStockAuthoritySnapshots }));
const loadStockDiscrepancies = vi.hoisted(() => vi.fn());
vi.mock('@/lib/inventory/stock-discrepancies-load', () => ({ loadStockDiscrepancies }));
vi.mock('../consumption-load', () => ({ loadEligibleConsumption }));
vi.mock('@/lib/vendor-universe/scorecard-load', () => ({ loadVendorScorecards }));
vi.mock('@/lib/buy/shop-extras-load', () => ({ loadShopExtras }));
vi.mock('@/lib/ordering/orders-load', () => ({ loadOpenOrders }));
vi.mock('@/lib/buy/reorder-board-load', () => ({ loadProductRoomRecords }));

import {
  loadItemDaysOfStockLeft,
  loadItemReorderBy,
  loadProductDaysOfStockLeft,
  loadReorderByPlans,
  type ReorderByLoadInput,
} from '../reorder-by-load';

const NOW = new Date('2026-09-23T15:00:00.000Z');
const DAY_MS = 86_400_000;
const VENDOR = '11111111-1111-4111-8111-111111111111';

function uses(count: number, each: number): QuantityChange[] {
  return Array.from({ length: count }, (_, n) => ({
    quantityDelta: -each,
    createdAt: new Date(NOW.getTime() - (n + 1) * DAY_MS),
  }));
}

function rec(o: Partial<ProductRoomRecord> & { itemId: string }): ProductRoomRecord {
  return {
    productKey: 'p1',
    productName: 'Gloves',
    buildingId: 'b1',
    buildingName: 'Main building',
    roomId: `room-${o.itemId}`,
    roomName: `Room ${o.itemId}`,
    onhand: 0,
    par: 0,
    parExplicit: false,
    ...o,
  };
}

function extra(o: Partial<ShopExtra> = {}): ShopExtra {
  return {
    onHand: 0,
    par: 0,
    hasVendors: true,
    storeCount: 1,
    min: 1,
    bestVendor: 'CheapCo',
    bestVendorId: VENDOR,
    bestNeedsVerification: false,
    bestIsLowest: true,
    bestImageUrl: null,
    bestUrl: null,
    bestPackSize: 1,
    bestPackPrice: 1,
    ...o,
  };
}

function scorecard(o: Partial<VendorScorecard> = {}): VendorScorecard {
  return {
    orders: 3,
    fillRate: 1,
    onTimePct: 1,
    avgCycleDays: 3.4,
    shortCount: 0,
    overCount: 0,
    matchCount: 3,
    confidence: 'medium',
    ...o,
  };
}

/** A client whose only read is the vendors' delivery settings. */
function fakeSb(vendors: { id: string; default_lead_days: number }[] = []) {
  const calls: [string, ...unknown[]][] = [];
  const chain: Record<string, unknown> = {
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ data: vendors, error: null }).then(resolve),
  };
  for (const m of ['select', 'eq', 'in']) {
    chain[m] = (...args: unknown[]) => {
      calls.push([m, ...args]);
      return chain;
    };
  }
  const from = vi.fn((table: string) => {
    calls.push(['from', table]);
    return chain;
  });
  return { sb: { from } as never, from, calls };
}

function loadInput(
  records: ProductRoomRecord[],
  o: Partial<ReorderByLoadInput> = {},
): ReorderByLoadInput {
  return {
    records,
    board: buildReorderBoard(records),
    offers: new Map(),
    openOrders: [],
    categories: new Map(),
    now: NOW,
    ...o,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  loadEligibleConsumption.mockResolvedValue(new Map());
  loadVendorScorecards.mockResolvedValue(new Map());
  loadShopExtras.mockResolvedValue(new Map());
  loadOpenOrders.mockResolvedValue([]);
  loadProductRoomRecords.mockResolvedValue([]);
  loadStockDiscrepancies.mockResolvedValue(new Map());
  loadStockAuthoritySnapshots.mockResolvedValue(new Map());
});

it('reuses the caller strict count-health result, including unavailable evidence', async () => {
  const { sb } = fakeSb();
  const records = [rec({ itemId: 'i1', onhand: 20, par: 10, parExplicit: true })];
  loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(10, 12)]]));
  const available = await loadReorderByPlans(
    sb,
    'org',
    loadInput(records, { countHealth: new Map() }),
  );
  expect([...available.values()][0]?.status).toBe('dated');
  const unavailable = await loadReorderByPlans(
    sb,
    'org',
    loadInput(records, { countHealth: null }),
  );
  expect([...unavailable.values()][0]?.evidence.stockNeedsVerification).toBe(true);
  expect(loadStockDiscrepancies).not.toHaveBeenCalled();
});

describe('loadReorderByPlans', () => {
  it('withholds dates when the committed authority read fails, even with healthy count and usage evidence', async () => {
    const records = [rec({ itemId: 'i1', onhand: 20, par: 60, parExplicit: true })];
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(10, 12)]]));
    const healthy = await loadReorderByPlans(fakeSb().sb, 'org', loadInput(records));
    expect([...healthy.values()][0]?.status).toBe('dated');
    loadStockAuthoritySnapshots.mockRejectedValue(new Error('missing required schema'));
    const failed = await loadReorderByPlans(fakeSb().sb, 'org', loadInput(records));
    expect([...failed.values()][0]).toMatchObject({
      status: 'insufficient_history',
      evidence: { stockNeedsVerification: true },
    });
  });
  it('uses the caller authority snapshot without a second inconsistent read', async () => {
    const records = [rec({ itemId: 'i1', onhand: 20, par: 60, parExplicit: true })];
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(10, 12)]]));
    const result = await loadReorderByPlans(
      fakeSb().sb,
      'org',
      loadInput(records, { authorities: null }),
    );
    expect([...result.values()][0]?.evidence.stockNeedsVerification).toBe(true);
    expect(loadStockAuthoritySnapshots).not.toHaveBeenCalled();
  });
  it('plans one building × product from both rooms’ stock and usage', async () => {
    const records = [
      rec({ itemId: 'i1', onhand: 10, par: 10, parExplicit: true }),
      rec({ itemId: 'i2', onhand: 14, par: 10, parExplicit: true }),
    ];
    loadEligibleConsumption.mockResolvedValue(
      new Map([
        ['i1', uses(12, 6)],
        ['i2', uses(6, 8)],
      ]),
    );
    const { sb } = fakeSb([{ id: VENDOR, default_lead_days: 5 }]);

    const plans = await loadReorderByPlans(
      sb,
      'org-1',
      loadInput(records, { offers: new Map([['p1', extra()]]) }),
    );

    const plan = plans.get('b1 p1');
    expect(plans.size).toBe(1);
    expect(plan?.status).toBe('dated');
    expect(plan?.evidence).toMatchObject({
      onHand: 24,
      sampleCount: 18,
      unitsPerWeek: 14,
      daysLeft: 12,
      leadDays: 5,
      leadSource: 'vendor',
    });
    expect(plan?.buildingName).toBe('Main building');
    expect(plan?.nextAction).toBeNull();
    // The whole org is read once for the board.
    expect(loadEligibleConsumption).toHaveBeenCalledWith(sb, 'org-1', {
      since: new Date(NOW.getTime() - 60 * DAY_MS).toISOString(),
      until: NOW.toISOString(),
      itemIds: undefined,
    });
  });

  it('gives no plan to a product an internal move fixes', async () => {
    const records = [
      rec({ itemId: 'i1', onhand: 20, par: 5, parExplicit: true }),
      rec({ itemId: 'i2', onhand: 0, par: 5, parExplicit: true }),
    ];
    const input = loadInput(records);
    expect(input.board.rebalances).toHaveLength(1);

    const plans = await loadReorderByPlans(fakeSb().sb, 'org-1', input);

    expect(plans.size).toBe(0);
    expect(loadEligibleConsumption).not.toHaveBeenCalled();
  });

  it('suggests the engine’s shortfall in the Buy card’s packs', async () => {
    const records = [
      rec({ itemId: 'i1', onhand: 10, par: 30, parExplicit: true }),
      rec({ itemId: 'i2', onhand: 14, par: 34, parExplicit: true }),
    ];
    const input = loadInput(records, { offers: new Map([['p1', extra({ bestPackSize: 24 })]]) });
    expect(input.board.buys[0]?.buyQty).toBe(40);

    const plans = await loadReorderByPlans(fakeSb().sb, 'org-1', input);

    expect(plans.get('b1 p1')?.suggested).toEqual({ packs: 2, packSize: 24, units: 48 });
  });

  it('finds the offer of a product without a catalog id through its stock row', async () => {
    const records = [
      rec({ itemId: 'i1', productKey: 'name:gloves', onhand: 0, par: 10, parExplicit: true }),
    ];
    const { sb, calls } = fakeSb([{ id: VENDOR, default_lead_days: 9 }]);

    const plans = await loadReorderByPlans(
      sb,
      'org-1',
      loadInput(records, {
        offers: new Map([['item:i1', extra({ bestPackSize: 12 })]]),
      }),
    );

    const plan = plans.get('b1 name:gloves');
    expect(plan?.suggested).toEqual({ packs: 1, packSize: 12, units: 12 });
    expect(plan?.evidence.leadDays).toBe(9);
    expect(calls).toContainEqual(['in', 'id', [VENDOR]]);
  });

  it('never sends a placeholder vendor id to the database', async () => {
    const records = [rec({ itemId: 'i1', parExplicit: true, par: 5, onhand: 1 })];
    const { sb, from } = fakeSb();

    const plans = await loadReorderByPlans(
      sb,
      'org-1',
      loadInput(records, {
        offers: new Map([['p1', extra({ bestVendorId: 'v:p1' })]]),
        categories: new Map([['p1', 'pharmacy']]),
      }),
    );

    expect(from).not.toHaveBeenCalled();
    expect(loadVendorScorecards).not.toHaveBeenCalled();
    expect(plans.get('b1 p1')?.evidence).toMatchObject({ leadDays: 7, leadSource: 'category' });
  });

  it('uses the measured delivery time from the store’s past orders', async () => {
    const records = [rec({ itemId: 'i1', onhand: 30, par: 5, parExplicit: true })];
    loadVendorScorecards.mockResolvedValue(
      new Map([[VENDOR, { vendorId: VENDOR, vendorName: 'CheapCo', scorecard: scorecard() }]]),
    );

    const plans = await loadReorderByPlans(
      fakeSb([{ id: VENDOR, default_lead_days: 9 }]).sb,
      'org-1',
      loadInput(records, { offers: new Map([['p1', extra()]]) }),
    );

    expect(plans.get('b1 p1')?.evidence).toMatchObject({ leadDays: 4, leadSource: 'measured' });
  });

  it('reads only the group’s rows when planning one building × product', async () => {
    const records = [
      rec({ itemId: 'i1' }),
      rec({ itemId: 'i2' }),
      rec({ itemId: 'i3', buildingId: 'b2' }),
      rec({ itemId: 'i4', productKey: 'p2' }),
    ];

    const plans = await loadReorderByPlans(
      fakeSb().sb,
      'org-1',
      loadInput(records, { only: { buildingId: 'b1', productKey: 'p1' } }),
    );

    expect([...plans.keys()]).toEqual(['b1 p1']);
    expect(loadEligibleConsumption).toHaveBeenCalledWith(expect.anything(), 'org-1', {
      since: new Date(NOW.getTime() - 60 * DAY_MS).toISOString(),
      until: NOW.toISOString(),
      itemIds: ['i1', 'i2'],
    });
  });

  it('counts only orders on the way to this building’s rows', async () => {
    const records = [
      rec({ itemId: 'i1', onhand: 24 }),
      rec({ itemId: 'i9', buildingId: 'b2', buildingName: 'Annex' }),
    ];
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(20, 6)]]));

    const plans = await loadReorderByPlans(
      fakeSb().sb,
      'org-1',
      loadInput(records, {
        openOrders: [
          {
            inventoryItemId: 'i1',
            expectedQty: 10,
            status: 'purchased',
            arrivalAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
          },
          { inventoryItemId: 'i1', expectedQty: null },
          { inventoryItemId: 'i9', expectedQty: 500 },
        ],
      }),
    );

    expect(plans.get('b1 p1')?.evidence).toMatchObject({
      incomingUnits: 10,
      incomingOrders: 2,
      incomingUnknownQty: 1,
    });
    expect(plans.get('b2 p1')?.evidence).toMatchObject({ incomingUnits: 500, incomingOrders: 1 });
  });

  it('asks for a target when no room has one', async () => {
    const plans = await loadReorderByPlans(
      fakeSb().sb,
      'org-1',
      loadInput([rec({ itemId: 'i1', onhand: 3 })]),
    );

    expect(plans.get('b1 p1')).toMatchObject({
      status: 'insufficient_history',
      nextAction: 'set_target',
      suggested: null,
    });
  });

  it('rethrows a failed vendor read', async () => {
    const chain: Record<string, unknown> = {
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: null, error: { message: 'vendors down' } }).then(resolve),
    };
    for (const m of ['select', 'eq', 'in']) chain[m] = () => chain;
    const sb = { from: () => chain } as never;

    await expect(
      loadReorderByPlans(
        sb,
        'org-1',
        loadInput([rec({ itemId: 'i1' })], { offers: new Map([['p1', extra()]]) }),
      ),
    ).rejects.toThrow('vendors down');
  });
});

describe('loadItemReorderBy', () => {
  it('returns null, without reading, for an item it does not know', async () => {
    const plan = await loadItemReorderBy(fakeSb().sb, 'org-1', {
      itemId: 'nope',
      category: null,
      records: [rec({ itemId: 'i1' })],
      now: NOW,
    });

    expect(plan).toBeNull();
    expect(loadShopExtras).not.toHaveBeenCalled();
    expect(loadEligibleConsumption).not.toHaveBeenCalled();
  });

  it('returns null, without reading, when an internal move fixes the item', async () => {
    const plan = await loadItemReorderBy(fakeSb().sb, 'org-1', {
      itemId: 'i2',
      category: null,
      records: [
        rec({ itemId: 'i1', onhand: 20, par: 5, parExplicit: true }),
        rec({ itemId: 'i2', onhand: 0, par: 5, parExplicit: true }),
      ],
      now: NOW,
    });

    expect(plan).toBeNull();
    expect(loadShopExtras).not.toHaveBeenCalled();
    expect(loadEligibleConsumption).not.toHaveBeenCalled();
  });

  it('plans the item’s own building with its category, offers and open orders', async () => {
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(20, 6)]]));
    loadOpenOrders.mockResolvedValue([
      {
        inventoryItemId: 'i1',
        expectedQty: 10,
        status: 'purchased',
        arrivalAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
      },
    ]);
    loadShopExtras.mockResolvedValue(
      new Map([['p1', extra({ bestVendorId: 'v:p1', bestPackSize: 6 })]]),
    );
    const { sb } = fakeSb();

    const plan = await loadItemReorderBy(sb, 'org-1', {
      itemId: 'i1',
      category: 'pharmacy',
      records: [
        rec({ itemId: 'i1', onhand: 24, par: 40, parExplicit: true }),
        rec({ itemId: 'i9', buildingId: 'b2', onhand: 0, par: 40, parExplicit: true }),
      ],
      now: NOW,
    });

    expect(loadShopExtras).toHaveBeenCalledWith(sb, 'org-1');
    expect(loadOpenOrders).toHaveBeenCalledWith(sb, 'org-1', { includeArrivals: true });
    expect(loadEligibleConsumption).toHaveBeenCalledWith(sb, 'org-1', {
      since: new Date(NOW.getTime() - 60 * DAY_MS).toISOString(),
      until: NOW.toISOString(),
      itemIds: ['i1'],
    });
    expect(plan?.buildingId).toBe('b1');
    expect(plan?.evidence).toMatchObject({
      onHand: 24,
      incomingUnits: 10,
      leadDays: 7,
      leadSource: 'category',
    });
    // Short 16 of its target, in packs of 6.
    expect(plan?.suggested).toEqual({ packs: 3, packSize: 6, units: 18 });
  });

  it('uses the board and offers the caller already has instead of re-reading the org', async () => {
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(20, 6)]]));
    const records = [rec({ itemId: 'i1', onhand: 24, par: 40, parExplicit: true })];
    const built = buildReorderBoard(records);
    expect(built.buys[0]?.buyQty).toBe(16);
    // A board that differs from what the records would build proves it is the one used.
    const board = { ...built, buys: built.buys.map((b) => ({ ...b, buyQty: 30 })) };

    const plan = await loadItemReorderBy(fakeSb().sb, 'org-1', {
      itemId: 'i1',
      category: null,
      records,
      now: NOW,
      board,
      extras: new Map([['p1', extra({ bestVendorId: 'v:p1', bestPackSize: 12 })]]),
    });

    expect(loadShopExtras).not.toHaveBeenCalled();
    expect(loadOpenOrders).toHaveBeenCalledOnce();
    expect(plan?.suggested).toEqual({ packs: 3, packSize: 12, units: 36 });
  });

  it('takes a passed board’s word on an internal move', async () => {
    const records = [rec({ itemId: 'i1', onhand: 20, par: 5, parExplicit: true })];
    const board = {
      ...buildReorderBoard(records),
      rebalances: buildReorderBoard([
        rec({ itemId: 'i1', onhand: 20, par: 5, parExplicit: true }),
        rec({ itemId: 'i2', onhand: 0, par: 5, parExplicit: true }),
      ]).rebalances,
    };
    expect(board.rebalances).toHaveLength(1);

    const plan = await loadItemReorderBy(fakeSb().sb, 'org-1', {
      itemId: 'i1',
      category: null,
      records,
      now: NOW,
      board,
    });

    expect(plan).toBeNull();
    expect(loadEligibleConsumption).not.toHaveBeenCalled();
  });
});

describe('loadItemDaysOfStockLeft', () => {
  const records = [
    rec({ itemId: 'i1', onhand: 24, par: 40, parExplicit: true }),
    rec({ itemId: 'i9', buildingId: 'b2', onhand: 0, par: 40, parExplicit: true }),
  ];

  it('returns how long the item’s building × product lasts, without reading prices', async () => {
    // 20 uses of 6 in 60 days is 2 a day; 24 on hand plus 10 on the way lasts 17 days.
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(20, 6)]]));
    loadOpenOrders.mockResolvedValue([
      {
        inventoryItemId: 'i1',
        expectedQty: 10,
        status: 'purchased',
        arrivalAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
      },
    ]);
    const { sb, from } = fakeSb([{ id: VENDOR, default_lead_days: 5 }]);

    const days = await loadItemDaysOfStockLeft(sb, 'org-1', { itemId: 'i1', now: NOW, records });

    expect(days).toBe(17);
    expect(loadProductRoomRecords).not.toHaveBeenCalled();
    // The store's offer only sets delivery time and pack size, which never move days left.
    expect(loadShopExtras).not.toHaveBeenCalled();
    expect(loadVendorScorecards).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
    expect(loadEligibleConsumption).toHaveBeenCalledWith(sb, 'org-1', {
      since: new Date(NOW.getTime() - 60 * DAY_MS).toISOString(),
      until: NOW.toISOString(),
      itemIds: ['i1'],
    });
  });

  it('reads the org’s records itself when the caller has none', async () => {
    loadProductRoomRecords.mockResolvedValue(records);
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(20, 6)]]));
    const { sb } = fakeSb();

    const days = await loadItemDaysOfStockLeft(sb, 'org-1', { itemId: 'i1', now: NOW });

    expect(loadProductRoomRecords).toHaveBeenCalledWith(sb, 'org-1');
    expect(days).toBe(12);
  });

  it('uses the caller board but withholds a date when a sibling has no observed series', async () => {
    const moveRecords = [
      rec({ itemId: 'i1', onhand: 20, par: 5, parExplicit: true }),
      rec({ itemId: 'i2', onhand: 0, par: 5, parExplicit: true }),
    ];
    loadEligibleConsumption.mockResolvedValue(new Map([['i2', uses(20, 6)]]));

    const days = await loadItemDaysOfStockLeft(fakeSb().sb, 'org-1', {
      itemId: 'i2',
      now: NOW,
      records: moveRecords,
      board: { ...buildReorderBoard(moveRecords), rebalances: [] },
    });

    expect(days).toBeNull();
  });

  it('is null without a dated plan', async () => {
    const { sb } = fakeSb();
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(2, 6)]]));

    // Too little history.
    expect(await loadItemDaysOfStockLeft(sb, 'org-1', { itemId: 'i1', now: NOW, records })).toBe(
      null,
    );
    // An item it does not know.
    expect(
      await loadItemDaysOfStockLeft(sb, 'org-1', { itemId: 'nope', now: NOW, records }),
    ).toBeNull();
    // An internal move fixes it.
    expect(
      await loadItemDaysOfStockLeft(sb, 'org-1', {
        itemId: 'i2',
        now: NOW,
        records: [
          rec({ itemId: 'i1', onhand: 20, par: 5, parExplicit: true }),
          rec({ itemId: 'i2', onhand: 0, par: 5, parExplicit: true }),
        ],
      }),
    ).toBeNull();
  });
});

describe('loadProductDaysOfStockLeft', () => {
  // 20 uses of 6 in 60 days is 2 a day in each building: the main building's
  // 60 last 30 days, the annex's 10 last 5.
  const twoBuildings = [
    rec({ itemId: 'i1', onhand: 60, par: 40, parExplicit: true }),
    rec({ itemId: 'i9', buildingId: 'b2', buildingName: 'Annex', onhand: 10 }),
    rec({ itemId: 'i4', productKey: 'p2', onhand: 1 }),
  ];

  it('measures the building that runs out first, as the Buy card’s date does', async () => {
    loadEligibleConsumption.mockResolvedValue(
      new Map([
        ['i1', uses(20, 6)],
        ['i9', uses(20, 6)],
      ]),
    );
    const { sb, from } = fakeSb();

    const days = await loadProductDaysOfStockLeft(sb, 'org-1', {
      itemId: 'i1',
      now: NOW,
      records: twoBuildings,
    });

    // The card's row is in the slower building; the card's date is the annex's.
    expect(days).toBe(5);
    expect(loadProductRoomRecords).not.toHaveBeenCalled();
    // Only the product's rows, in every building, and never the org's prices.
    expect(loadEligibleConsumption).toHaveBeenCalledWith(sb, 'org-1', {
      since: new Date(NOW.getTime() - 60 * DAY_MS).toISOString(),
      until: NOW.toISOString(),
      itemIds: ['i1', 'i9'],
    });
    expect(loadShopExtras).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it('measures another building when an internal move fixes the item’s own', async () => {
    const records = [
      rec({ itemId: 'i1', onhand: 20, par: 5, parExplicit: true }),
      rec({ itemId: 'i2', onhand: 0, par: 5, parExplicit: true }),
      rec({ itemId: 'i9', buildingId: 'b2', buildingName: 'Annex', onhand: 10 }),
    ];
    loadEligibleConsumption.mockResolvedValue(new Map([['i9', uses(20, 6)]]));

    const days = await loadProductDaysOfStockLeft(fakeSb().sb, 'org-1', {
      itemId: 'i2',
      now: NOW,
      records,
    });

    expect(days).toBe(5);
  });

  it('counts orders on the way, and reads the org’s records when the caller has none', async () => {
    loadProductRoomRecords.mockResolvedValue(twoBuildings);
    loadOpenOrders.mockResolvedValue([
      {
        inventoryItemId: 'i9',
        expectedQty: 10,
        status: 'purchased',
        arrivalAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
      },
    ]);
    loadEligibleConsumption.mockResolvedValue(
      new Map([
        ['i1', uses(20, 6)],
        ['i9', uses(20, 6)],
      ]),
    );
    const { sb } = fakeSb();

    const days = await loadProductDaysOfStockLeft(sb, 'org-1', { itemId: 'i1', now: NOW });

    expect(loadProductRoomRecords).toHaveBeenCalledWith(sb, 'org-1');
    expect(days).toBe(10);
  });

  it('is null when no building has a date, or the item is unknown', async () => {
    const { sb } = fakeSb();
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(2, 6)]]));

    expect(
      await loadProductDaysOfStockLeft(sb, 'org-1', {
        itemId: 'i1',
        now: NOW,
        records: twoBuildings,
      }),
    ).toBeNull();
    expect(
      await loadProductDaysOfStockLeft(sb, 'org-1', {
        itemId: 'nope',
        now: NOW,
        records: twoBuildings,
      }),
    ).toBeNull();
  });
});

describe('count readiness (PM-662)', () => {
  it.each(['count_may_be_off', 'camera_drift'])(
    'holds %s rather than quoting a date',
    async (kind) => {
      const record = rec({ itemId: 'i1', onhand: 20, par: 60, parExplicit: true });
      loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(6, 20)]]));
      loadStockDiscrepancies.mockResolvedValue(new Map([['i1', { kind }]]));
      const plans = await loadReorderByPlans({} as never, 'org-1', loadInput([record]));
      expect([...plans.values()][0]).toMatchObject({
        status: 'insufficient_history',
        evidence: { stockNeedsVerification: true, daysLeft: null },
      });
    },
  );
  it('holds a failed count health read rather than treating it as no conflicts', async () => {
    const record = rec({ itemId: 'i1', onhand: 20, par: 60, parExplicit: true });
    loadEligibleConsumption.mockResolvedValue(new Map([['i1', uses(6, 20)]]));
    loadStockDiscrepancies.mockRejectedValue(new Error('offline'));
    const plans = await loadReorderByPlans({} as never, 'org-1', loadInput([record]));
    expect([...plans.values()][0]?.evidence.stockNeedsVerification).toBe(true);
  });
});
