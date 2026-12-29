import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '../../../tests/helpers/fake-supabase';
import { spendMetricFixture, SPEND_ORG } from '../../../tests/fixtures/spend-metrics';
import type { SpendRequest } from '@/lib/reports/spend-metrics';
import { planReorderBy } from '@/lib/buy-agent/reorder-by';
import { stockAuthorityFixture } from '../../../tests/fixtures/stock-authority';

const doubles = vi.hoisted(() => ({
  plans: vi.fn(),
  orders: vi.fn(),
  extras: vi.fn(),
  billing: vi.fn(),
  purchase: vi.fn(),
  verified: vi.fn(),
}));
vi.mock('@/lib/buy-agent/reorder-by-load', () => ({ loadReorderByPlans: doubles.plans }));
vi.mock('@/lib/ordering/orders-load', () => ({ loadOpenOrders: doubles.orders }));
vi.mock('@/lib/buy/shop-extras-load', () => ({ loadShopExtras: doubles.extras }));
vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: doubles.billing }));
vi.mock('@/lib/reports/spend-metrics-load', () => ({ loadAllSpendFactsV1: doubles.purchase }));
vi.mock('@/lib/sourcing/verified-comparison-load', () => ({
  loadVerifiedComparison: doubles.verified,
}));
import { loadItemIntelligenceV1 } from '../item-intelligence-load';

const product = '10000000-0000-4000-8000-000000000001',
  building = '10000000-0000-4000-8000-000000000002',
  item = '10000000-0000-4000-8000-000000000003',
  room = '10000000-0000-4000-8000-000000000004';
const now = new Date('2026-10-25T12:00:00Z');
const record = {
  itemId: item,
  productKey: product,
  productName: 'Cable',
  buildingId: building,
  roomId: room,
  roomName: 'Stock',
  onhand: 20,
  par: 60,
  parExplicit: true,
};
const input = { itemId: item, category: null, now, records: [record] };
beforeEach(() => {
  vi.clearAllMocks();
  doubles.billing.mockResolvedValue({ plan: 'pro' });
  doubles.orders.mockResolvedValue([]);
  doubles.extras.mockResolvedValue(new Map());
  doubles.purchase.mockImplementation((_sb: unknown, _org: string, request: SpendRequest) =>
    Promise.resolve({ metrics: spendMetricFixture(request), facts: [] }),
  );
  doubles.plans.mockResolvedValue(
    new Map([
      [
        building + ' ' + product,
        planReorderBy({
          buildingId: building,
          buildingName: 'Test',
          productKey: product,
          productName: 'Cable',
          consumption: [],
          onHand: 20,
          incoming: [],
          asOf: now.toISOString(),
          hasTarget: true,
          shortfallUnits: 40,
          packSize: 1,
          lead: { scorecard: null, vendorLeadDays: 5, category: null },
        }),
      ],
    ]),
  );
});
describe('ItemIntelligence authorized IO', () => {
  it('uses real authority read shape and explicit full-count evidence without inventing history coverage', async () => {
    const row = stockAuthorityFixture();
    const { sb } = fakeSupabase({ stock_authority_health_v1: [row], scan_commits: [] });
    const result = await loadItemIntelligenceV1(sb, SPEND_ORG, input);
    expect(result?.stock.authorityStatus).toBe('available');
    expect(result?.stock.lastVerified).toEqual({
      at: row.anchor_at,
      evidenceIds: [row.anchor_evidence],
    });
    expect(result?.provenance).toMatchObject({
      sourceSync: row.last_success_at,
      effectiveThrough: null,
    });
    expect(doubles.plans.mock.calls[0]?.[2]).toMatchObject({ authorities: new Map([[item, row]]) });
  });
  it('never quotes stores (a metered call) unless verified offers are asked for', async () => {
    const { sb } = fakeSupabase({ stock_authority_health_v1: [], scan_commits: [] });
    const result = await loadItemIntelligenceV1(sb, SPEND_ORG, input);
    expect(doubles.verified).not.toHaveBeenCalled();
    expect(result?.offers).toEqual({ status: 'not_requested', values: null });
  });
  it("compares verified offers for the item's exact product, building and plan when asked", async () => {
    const { sb } = fakeSupabase({ stock_authority_health_v1: [], scan_commits: [] });
    doubles.verified.mockResolvedValue({ status: 'no_confirmed_listing' });
    const viewer = { userId: 'user-1', role: 'owner' as const };
    const result = await loadItemIntelligenceV1(sb, SPEND_ORG, {
      ...input,
      includeVerifiedOffers: { viewer },
    });
    expect(doubles.verified).toHaveBeenCalledTimes(1);
    expect(doubles.verified.mock.calls[0]?.slice(0, 2)).toEqual([sb, SPEND_ORG]);
    expect(doubles.verified.mock.calls[0]?.[2]).toMatchObject({
      productId: product,
      buildingId: building,
      asOf: now.toISOString(),
      viewer,
    });
    expect(doubles.verified.mock.calls[0]?.[2]).toHaveProperty('plan');
    expect(result?.offers).toEqual({ status: 'no_confirmed_listing', values: null });
  });
  it('does not turn missing authority schema into unmanaged stock or a precise plan', async () => {
    const { sb } = fakeSupabase({ scan_commits: [] }, { failTable: 'stock_authority_health_v1' });
    const result = await loadItemIntelligenceV1(sb, SPEND_ORG, input);
    expect(result?.stock).toMatchObject({ authorityStatus: 'unavailable', onHand: null });
    expect(result?.reorder).toMatchObject({ nextAction: 'verify_count', orderBy: null });
    expect(doubles.plans.mock.calls[0]?.[2]).toMatchObject({ authorities: null });
  });
  it('passes the exact product/building/window to the shared spend reader and preserves unknown authority', async () => {
    const { sb } = fakeSupabase({ stock_authority_health_v1: [], scan_commits: [] });
    const result = await loadItemIntelligenceV1(sb, SPEND_ORG, {
      ...input,
      includePurchases: true,
    });
    expect(doubles.purchase.mock.calls[0]?.slice(0, 2)).toEqual([sb, SPEND_ORG]);
    expect(doubles.purchase.mock.calls[0]?.[2] as unknown).toMatchObject({
      filters: { productIds: [product], buildingIds: [building] },
      dateBasis: 'purchase_business_date',
    });
    expect(result?.stock.authority).toBeNull();
    expect(result?.reorder.orderReady).toBe(false);
    expect(result?.reorder.nextAction).toBe('verify_history');
    expect(doubles.orders).toHaveBeenCalledWith(sb, SPEND_ORG, { includeArrivals: true });
  });
  it('does not bypass the existing spend entitlement or query private purchase facts', async () => {
    doubles.billing.mockResolvedValue({ plan: 'starter' });
    const { sb } = fakeSupabase({ stock_authority_health_v1: [], scan_commits: [] });
    expect(
      (await loadItemIntelligenceV1(sb, SPEND_ORG, { ...input, includePurchases: true }))?.purchase
        .status,
    ).toBe('restricted');
    expect(doubles.purchase).not.toHaveBeenCalled();
  });
  it('does not invent exact identity from a name-only item', async () => {
    expect(
      await loadItemIntelligenceV1({} as never, SPEND_ORG, {
        ...input,
        records: [{ ...record, productKey: 'name:cable' }],
      }),
    ).toBeNull();
    expect(doubles.orders).not.toHaveBeenCalled();
    expect(doubles.purchase).not.toHaveBeenCalled();
  });
  it('pages count receipts, respects org/time and only credits explicitly counted items', async () => {
    const receipts = Array.from({ length: 1001 }, (_, n) => ({
      id: String(n).padStart(4, '0'),
      organization_id: SPEND_ORG,
      room_id: room,
      created_at: '2026-10-01T12:00:00Z',
      receipt: { counted_inventory_item_ids: [item] },
    }));
    const { sb, queries } = fakeSupabase({
      stock_authority_health_v1: [],
      scan_commits: [
        ...receipts,
        {
          id: 'future',
          organization_id: SPEND_ORG,
          room_id: room,
          created_at: '2026-11-01T12:00:00Z',
          receipt: { counted_inventory_item_ids: [item] },
        },
        {
          id: 'foreign',
          organization_id: product,
          room_id: room,
          created_at: '2026-10-24T12:00:00Z',
          receipt: { counted_inventory_item_ids: [item] },
        },
        {
          id: 'partial',
          organization_id: SPEND_ORG,
          room_id: room,
          created_at: '2026-10-24T12:00:00Z',
          receipt: { counted_inventory_item_ids: [product] },
        },
      ],
    });
    const result = await loadItemIntelligenceV1(sb, SPEND_ORG, input);
    expect(result?.stock.lastVerified?.at).toBe('2026-10-01T12:00:00Z');
    expect(queries.filter((q) => q.table === 'scan_commits')).toHaveLength(3);
    for (const q of queries) expect(q.calls).toContainEqual(['eq', 'organization_id', SPEND_ORG]);
  });
  it('does not turn a failed count or purchase read into empty evidence', async () => {
    const { sb } = fakeSupabase(
      { stock_authority_health_v1: [], scan_commits: [] },
      { failTable: 'scan_commits' },
    );
    await expect(loadItemIntelligenceV1(sb, SPEND_ORG, input)).rejects.toThrow('unavailable');
    const healthy = fakeSupabase({ stock_authority_health_v1: [], scan_commits: [] });
    doubles.purchase.mockRejectedValue(new Error('permission denied'));
    await expect(
      loadItemIntelligenceV1(healthy.sb, SPEND_ORG, { ...input, includePurchases: true }),
    ).rejects.toThrow('permission denied');
  });
});
