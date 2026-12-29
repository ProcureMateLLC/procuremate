import { buildItemIntelligenceV1 } from '@/lib/inventory/item-intelligence';
import { planReorderBy, type ReorderByInput } from '@/lib/buy-agent/reorder-by';
import { spendFactFixture, spendMetricFixture, SPEND_ORG } from './spend-metrics';

export const CABLE_NOW = '2026-10-25T12:00:00.000Z';
export const CABLE_RECORD = {
  itemId: '10000000-0000-4000-8000-000000000003',
  productKey: '10000000-0000-4000-8000-000000000001',
  productName: 'USB-C cable, 2 m',
  buildingId: '10000000-0000-4000-8000-000000000002',
  buildingName: 'Main building',
  roomId: '10000000-0000-4000-8000-000000000004',
  roomName: 'Stock',
  onhand: 20,
  recordedOnHand: 20,
  par: 60,
  parExplicit: true,
};
export function cablePlan(overrides: Partial<ReorderByInput> = {}) {
  return planReorderBy({
    ...CABLE_RECORD,
    consumption: Array.from({ length: 6 }, (_, n) => ({
      quantityDelta: -20,
      createdAt: new Date(`2026-10-${10 + n}T12:00:00Z`),
      usage: {
        seriesKey: CABLE_RECORD.itemId,
        precision: 'instant' as const,
        subtype: 'sale' as const,
        window: { start: '2026-08-26T12:00:00Z', end: CABLE_NOW },
        coverage: {
          version: 'consumption-coverage-v1',
          sourceKey: 'approved-test-source',
          evidenceId: 'coverage-1',
          ownAnalytics: true,
          verifiedFrom: '2026-08-26T12:00:00Z',
          verifiedThrough: CABLE_NOW,
          interruptions: [],
        },
      },
    })),
    onHand: 20,
    asOf: CABLE_NOW,
    incoming: [],
    lead: { scorecard: null, vendorLeadDays: 5, category: null },
    shortfallUnits: 40,
    hasTarget: true,
    packSize: 1,
    ...overrides,
  });
}
export function cableIntelligence() {
  const scope = {
    organizationId: SPEND_ORG,
    productId: CABLE_RECORD.productKey,
    buildingId: CABLE_RECORD.buildingId,
    asOf: CABLE_NOW,
    window: { start: '2026-10-01', end: '2026-11-01', timezone: 'UTC' },
  };
  const facts = [
    spendFactFixture({
      productId: scope.productId,
      buildingId: scope.buildingId,
      amountMinor: '100000',
      sourceAmountMinor: '100000',
      unallocatedMinor: null,
      businessDate: '2026-10-20',
      effectiveDate: '2026-10-20',
      quantity: '100',
      unit: 'each',
    }),
  ];
  return buildItemIntelligenceV1({
    scope,
    records: [CABLE_RECORD],
    plan: cablePlan(),
    move: false,
    incoming: [],
    lastVerified: null,
    authorities: new Map(),
    countHealth: 'verified_read',
    purchase: {
      status: 'available',
      facts,
      metrics: spendMetricFixture(
        {
          ...scope.window,
          amountBasis: 'gross',
          dateBasis: 'purchase_business_date',
          filters: { productIds: [scope.productId], buildingIds: [scope.buildingId] },
        },
        facts,
      ),
    },
  });
}
