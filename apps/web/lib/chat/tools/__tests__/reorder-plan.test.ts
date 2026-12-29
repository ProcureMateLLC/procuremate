import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '@/tests/helpers/fake-supabase';
import { cablePlan, CABLE_NOW, CABLE_RECORD } from '@/tests/fixtures/item-intelligence';
import { SPEND_ORG } from '@/tests/fixtures/spend-metrics';
import { reorderByKey } from '@/lib/buy-agent/reorder-by';
import { reorderPlan } from '../reads';

const mocks = vi.hoisted(() => ({
  records: vi.fn(),
  plans: vi.fn(),
  offers: vi.fn(),
  orders: vi.fn(),
  health: vi.fn(),
  recs: vi.fn(),
}));
vi.mock('@/lib/buy/reorder-board-load', () => ({ loadProductRoomRecords: mocks.records }));
vi.mock('@/lib/buy-agent/reorder-by-load', () => ({ loadReorderByPlans: mocks.plans }));
vi.mock('@/lib/buy/shop-extras-load', () => ({ loadShopExtras: mocks.offers }));
vi.mock('@/lib/ordering/orders-load', () => ({ loadOpenOrders: mocks.orders }));
vi.mock('@/lib/inventory/stock-discrepancies-load', () => ({
  loadStockDiscrepancies: mocks.health,
}));
vi.mock('@/lib/recommendations/reads', () => ({ listActiveRecs: mocks.recs }));

function database() {
  return fakeSupabase({
    inventory_items: [
      {
        id: CABLE_RECORD.itemId,
        category: 'electronics',
        organization_id: SPEND_ORG,
        removed_at: null,
      },
    ],
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(CABLE_NOW));
  mocks.records.mockResolvedValue([CABLE_RECORD]);
  const plan = cablePlan();
  mocks.plans.mockResolvedValue(new Map([[reorderByKey(plan.buildingId, plan.productKey), plan]]));
  mocks.offers.mockResolvedValue(new Map());
  mocks.orders.mockResolvedValue([]);
  mocks.health.mockResolvedValue(new Map());
  mocks.recs.mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());

describe('shared assistant reorder plan', () => {
  it('finds the cable order in three days even with no saved recommendation and ten days of stock', async () => {
    const { sb, queries } = database();
    const result = await reorderPlan(sb, SPEND_ORG);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      itemId: CABLE_RECORD.itemId,
      currentQty: 20,
      daysUntilStockout: 10,
      daysUntilOrder: 3,
      orderBy: '2026-10-28T12:00:00.000Z',
      recId: null,
      suggestedLandedCost: null,
    });
    expect(mocks.plans).toHaveBeenCalledWith(
      sb,
      SPEND_ORG,
      expect.objectContaining({
        now: new Date(CABLE_NOW),
        categories: new Map([[CABLE_RECORD.productKey, 'electronics']]),
      }),
    );
    expect(mocks.orders).toHaveBeenCalledWith(sb, SPEND_ORG, { includeArrivals: true });
    expect(queries[0]?.calls).toContainEqual(['eq', 'organization_id', SPEND_ORG]);
  });
  it('today means order today and cannot promote an order due three days later', async () => {
    expect((await reorderPlan(database().sb, SPEND_ORG, { window: 'today' })).items).toEqual([]);
    const plan = cablePlan({ onHand: 6 });
    mocks.plans.mockResolvedValue(new Map([['today', plan]]));
    expect(
      (await reorderPlan(database().sb, SPEND_ORG, { window: 'today' })).items[0]?.daysUntilOrder,
    ).toBe(0);
  });
  it('keeps one plan per building and product, rather than deduplicating distinct building shortages', async () => {
    const otherBuilding = '10000000-0000-4000-8000-000000000007';
    mocks.records.mockResolvedValue([
      CABLE_RECORD,
      { ...CABLE_RECORD, itemId: 'other-room' },
      { ...CABLE_RECORD, itemId: 'other-building-item', buildingId: otherBuilding },
    ]);
    mocks.plans.mockResolvedValue(
      new Map([
        ['a', cablePlan()],
        ['b', cablePlan({ buildingId: otherBuilding })],
      ]),
    );
    const result = await reorderPlan(database().sb, SPEND_ORG);
    expect(result.items.map((r) => r.buildingId)).toEqual([CABLE_RECORD.buildingId, otherBuilding]);
  });
  it('keeps unknown counts/history visible as verification without fabricating dates', async () => {
    mocks.plans.mockResolvedValue(
      new Map([['unknown', cablePlan({ stockReady: false, onHand: 0 })]]),
    );
    const item = (await reorderPlan(database().sb, SPEND_ORG, { window: 'today' })).items[0];
    expect(item).toMatchObject({
      currentQty: null,
      daysUntilOrder: null,
      daysUntilStockout: null,
      orderBy: null,
      urgencyLevel: 'unknown',
    });
    expect(item?.evidence.headline).toBe('Verify the count before planning');
    expect(item?.evidence.rows.some((r) => r.value === '0 units')).toBe(false);
  });
  it('does not hide an unmeasured item behind a distant computed date', async () => {
    mocks.plans.mockResolvedValue(
      new Map([['unmeasured', cablePlan({ hasTarget: false, onHand: 1000 })]]),
    );
    const item = (await reorderPlan(database().sb, SPEND_ORG, { window: 'today' })).items[0];
    expect(item?.orderBy).toBeNull();
    expect(item?.evidence.headline).toBe('Set a target before planning');
  });
  it('uses the existing move decision, held for verification if count health fails', async () => {
    mocks.records.mockResolvedValue([
      { ...CABLE_RECORD, onhand: 0, recordedOnHand: 0, par: 5 },
      {
        ...CABLE_RECORD,
        itemId: 'sibling',
        roomId: 'sibling-room',
        onhand: 20,
        recordedOnHand: 20,
        par: 5,
      },
    ]);
    mocks.plans.mockResolvedValue(new Map());
    expect((await reorderPlan(database().sb, SPEND_ORG)).moves[0]?.action).toBe('move');
    mocks.health.mockRejectedValue(new Error('count read unavailable'));
    expect((await reorderPlan(database().sb, SPEND_ORG)).moves[0]?.action).toBe('verify_count');
  });
  it('fails explicitly when records or arrival evidence could not be read', async () => {
    mocks.orders.mockRejectedValue(new Error('arrival read unavailable'));
    await expect(reorderPlan(database().sb, SPEND_ORG)).rejects.toThrow('arrival read unavailable');
  });
});
