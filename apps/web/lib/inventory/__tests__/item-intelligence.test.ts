import { describe, expect, it } from 'vitest';
import { buildItemIntelligenceV1 } from '../item-intelligence';
import { planReorderBy } from '@/lib/buy-agent/reorder-by';
import {
  spendFactFixture,
  spendMetricFixture,
  SPEND_ORG,
} from '../../../tests/fixtures/spend-metrics';

const product = '10000000-0000-4000-8000-000000000001',
  building = '10000000-0000-4000-8000-000000000002';
const now = '2026-10-25T12:00:00.000Z';
const record = {
  itemId: '10000000-0000-4000-8000-000000000003',
  productKey: product,
  productName: 'Exact cable',
  buildingId: building,
  roomId: '10000000-0000-4000-8000-000000000004',
  roomName: 'Stock',
  onhand: 20,
  par: 60,
  parExplicit: true,
};
const scope = {
  organizationId: SPEND_ORG,
  productId: product,
  buildingId: building,
  asOf: now,
  window: { start: '2026-10-01', end: '2026-11-01', timezone: 'UTC' },
};
const consumption = Array.from({ length: 6 }, (_, n) => ({
  quantityDelta: -20,
  createdAt: new Date(`2026-10-${10 + n}T12:00:00Z`),
  usage: {
    seriesKey: record.itemId,
    precision: 'instant' as const,
    subtype: 'sale' as const,
    window: { start: '2026-08-26T12:00:00Z', end: now },
    coverage: {
      version: 'consumption-coverage-v1',
      sourceKey: 'approved-test-source',
      evidenceId: 'coverage-1',
      ownAnalytics: true,
      verifiedFrom: '2026-08-26T12:00:00Z',
      verifiedThrough: now,
      interruptions: [],
    },
  },
}));
function fixture() {
  const plan = planReorderBy({
    buildingId: building,
    buildingName: 'Test',
    productKey: product,
    productName: 'Exact cable',
    consumption,
    onHand: 20,
    asOf: now,
    incoming: [],
    lead: { scorecard: null, vendorLeadDays: 5, category: null },
    shortfallUnits: 40,
    hasTarget: true,
    packSize: 1,
  });
  return {
    scope,
    records: [record],
    plan,
    move: false,
    incoming: [],
    purchase: { status: 'not_requested' as const, metrics: null, facts: [] },
    lastVerified: null,
    authorities: new Map(),
    countHealth: 'verified_read' as const,
  };
}
const fact = (overrides: Parameters<typeof spendFactFixture>[0] = {}) =>
  spendFactFixture({
    productId: product,
    buildingId: building,
    quantity: '3',
    unit: 'each',
    businessDate: '2026-10-20',
    effectiveDate: '2026-10-20',
    amountMinor: '100',
    ...overrides,
  });
const purchase = (facts: ReturnType<typeof fact>[]) => ({
  status: 'available' as const,
  facts,
  metrics: spendMetricFixture(
    {
      ...scope.window,
      amountBasis: 'gross',
      dateBasis: 'purchase_business_date',
      filters: { productIds: [product], buildingIds: [building] },
    },
    facts,
  ),
});

describe('ItemIntelligence v1', () => {
  it('publishes the same cable plan, exact scope and explicit missing integration gates', () => {
    const answer = buildItemIntelligenceV1(fixture());
    expect(answer.version).toBe('item-intelligence-v1');
    expect(answer.reorder).toMatchObject({
      action: 'buy',
      orderBy: '2026-10-28T12:00:00.000Z',
      units: 40,
      packs: 40,
      orderReady: false,
    });
    expect(answer.stock).toMatchObject({
      onHand: 20,
      available: null,
      authority: null,
      authorityStatus: 'not_managed',
    });
    expect(answer.usage?.unitsPerDay).toBe(2);
    expect(answer.quality.missing).toContain('stock_authority_not_managed');
    expect(answer.offers).toEqual({ status: 'not_requested', values: null });
    expect(answer.quality.missing).toContain('offer_contract');
    expect(answer.provenance.evidenceIds).toContain('coverage-1');
  });
  it('carries compared verified offers (PM-654) without making the order ready', () => {
    const listing = {
      retailer: 'amazon' as const,
      productUrl: 'https://www.amazon.com/dp/B0B5Y7KCS8',
      unitsInOnePurchase: 12,
      unit: 'each',
      outcome: { state: 'ok' as const },
      comparison: {
        version: 'delivered-comparison-v1' as const,
        state: 'unavailable' as const,
        bestOfferId: null,
        rows: [
          {
            offerId: 'zinc-offer:1',
            eligible: false,
            reasons: ['tax_unverified'],
            packs: '4',
            suppliedUnits: '48',
            excessUnits: '8',
            total: null,
            evidenceIds: ['zinc:amazon:B0B5Y7KCS8:t', 'selected-listing:ident-1'],
          },
        ],
        reasons: [],
      },
      rejected: [],
    };
    const answer = buildItemIntelligenceV1({
      ...fixture(),
      offers: { status: 'available', listings: [listing] },
    });
    expect(answer.offers).toEqual({ status: 'available', values: [listing] });
    expect(answer.quality.missing).not.toContain('offer_contract');
    expect(answer.reorder.orderReady).toBe(false);
    expect(answer.provenance.evidenceIds).toEqual(
      expect.arrayContaining(['selected-listing:ident-1', 'zinc:amazon:B0B5Y7KCS8:t']),
    );
  });
  it('keeps the offer gap open when no listing was confirmed', () => {
    const answer = buildItemIntelligenceV1({
      ...fixture(),
      offers: { status: 'no_confirmed_listing' },
    });
    expect(answer.offers).toEqual({ status: 'no_confirmed_listing', values: null });
    expect(answer.quality.missing).toContain('offer_contract');
  });
  it('retains exact price as a ratio and counts procurement quantities in distinct units', () => {
    const first = fact({
      id: '10000000-0000-4000-8000-000000000010',
      quantity: '9007199254740993.1',
      businessDate: '2026-10-19',
      effectiveDate: '2026-10-19',
    });
    const answer = buildItemIntelligenceV1({
      ...fixture(),
      purchase: purchase([
        first,
        fact({ quantity: '0.2' }),
        fact({
          id: '10000000-0000-4000-8000-000000000011',
          quantity: '2',
          unit: 'case',
          businessDate: '2026-10-18',
          effectiveDate: '2026-10-18',
        }),
      ]),
    });
    expect(answer.purchase.quantity?.byUnit.find((g) => g.unit === 'each')?.quantity).toBe(
      '9007199254740993.3',
    );
    expect(answer.purchase.quantity?.byUnit.find((g) => g.unit === 'case')?.quantity).toBe('2');
    expect(answer.purchase.lastPrice).toMatchObject({
      amountMinor: '100',
      perQuantity: '0.2',
      basis: 'allocated_gross_purchase',
    });
  });
  it('does not turn financial credits into physical returned units or a last paid price', () => {
    const answer = buildItemIntelligenceV1({
      ...fixture(),
      purchase: purchase([
        fact(),
        fact({
          id: '10000000-0000-4000-8000-000000000011',
          measureKind: 'supplier_credit',
          amountMinor: '-100',
          quantity: '3',
          businessDate: '2026-10-22',
          effectiveDate: '2026-10-22',
        }),
      ]),
    });
    expect(answer.purchase.quantity?.byUnit[0]?.quantity).toBe('3');
    expect(answer.purchase.lastPrice?.businessDate).toBe('2026-10-20');
    expect(answer.purchase.spend?.[0]?.amountMinor).toBe('0');
  });
  it('does not choose an invented last price among same-day date-only purchases', () => {
    const answer = buildItemIntelligenceV1({
      ...fixture(),
      purchase: purchase([fact(), fact({ id: '10000000-0000-4000-8000-000000000011' })]),
    });
    expect(answer.purchase.lastPrice).toBeNull();
  });
  it('orders real purchase instants across timezone offsets without lexicographic dates', () => {
    const later = fact({
      datePrecision: 'instant',
      occurredAt: '2026-10-20T10:00:00-04:00',
      amountMinor: '200',
    });
    const earlier = fact({
      id: '10000000-0000-4000-8000-000000000011',
      datePrecision: 'instant',
      occurredAt: '2026-10-20T13:00:00Z',
    });
    expect(
      buildItemIntelligenceV1({ ...fixture(), purchase: purchase([earlier, later]) }).purchase
        .lastPrice?.amountMinor,
    ).toBe('200');
    expect(
      buildItemIntelligenceV1({
        ...fixture(),
        purchase: purchase([later, { ...earlier, occurredAt: '2026-10-20T14:00:00Z' }]),
      }).purchase.lastPrice,
    ).toBeNull();
  });
  it('keeps unknown quantities separate from observed quantities', () => {
    const answer = buildItemIntelligenceV1({
      ...fixture(),
      purchase: purchase([fact({ quantity: null, unit: null })]),
    });
    expect(answer.purchase.quantity).toEqual({ unknownCount: 1, byUnit: [] });
    expect(answer.purchase.lastPrice).toBeNull();
  });
  it.each(['missing', 'negative', 'conflicting'] as const)(
    'holds %s counts without a date',
    (kind) => {
      const r = {
        ...record,
        onhand: kind === 'negative' ? -3 : 20,
        stockNeedsVerification: true as const,
        ...(kind === 'missing' ? { recordedOnHand: null } : {}),
      };
      const answer = buildItemIntelligenceV1({ ...fixture(), records: [r] });
      expect(answer.stock.onHand).toBeNull();
      expect(answer.reorder).toMatchObject({
        action: 'verify',
        nextAction: 'verify_count',
        orderBy: null,
        units: null,
        orderReady: false,
      });
      if (kind === 'negative') expect(answer.stock.recordedByItem[0]?.onHand).toBe(-3);
      if (kind === 'missing') expect(answer.stock.recordedByItem[0]?.onHand).toBeNull();
    },
  );
  it('preserves the engine move and no-target decisions', () => {
    expect(buildItemIntelligenceV1({ ...fixture(), move: true, plan: null }).reorder.action).toBe(
      'move',
    );
    expect(
      buildItemIntelligenceV1({
        ...fixture(),
        records: [{ ...record, par: 0, parExplicit: false }],
      }).reorder,
    ).toMatchObject({ nextAction: 'set_target', orderBy: null, units: null });
  });
  it('refuses incomplete, repeated or differently scoped purchase contributions', () => {
    const p = purchase([fact()]);
    expect(() => buildItemIntelligenceV1({ ...fixture(), purchase: { ...p, facts: [] } })).toThrow(
      'do not reconcile',
    );
    expect(() =>
      buildItemIntelligenceV1({ ...fixture(), purchase: { ...p, facts: [fact(), fact()] } }),
    ).toThrow('do not reconcile');
    expect(() =>
      buildItemIntelligenceV1({
        ...fixture(),
        purchase: { ...p, facts: [fact({ productId: building })] },
      }),
    ).toThrow('do not reconcile');
    expect(() =>
      buildItemIntelligenceV1({
        ...fixture(),
        scope: { ...scope, window: { ...scope.window, start: '2026-10-02' } },
        purchase: p,
      }),
    ).toThrow('purchase scope');
  });
  it('rejects mismatched stock, purchase and incoming scopes', () => {
    expect(() =>
      buildItemIntelligenceV1({ ...fixture(), records: [{ ...record, productKey: building }] }),
    ).toThrow('stock scope');
    expect(() =>
      buildItemIntelligenceV1({
        ...fixture(),
        incoming: [{ inventoryItemId: 'another', expectedQty: 99 }],
      }),
    ).toThrow('incoming scope');
    const p = purchase([fact()]);
    p.metrics.organizationId = building;
    expect(() => buildItemIntelligenceV1({ ...fixture(), purchase: p })).toThrow('purchase scope');
  });
});
