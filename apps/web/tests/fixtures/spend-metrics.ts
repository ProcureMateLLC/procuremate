import {
  spendRequestSchema,
  spendWindow,
  type SpendMetrics,
  type SpendFact,
  type SpendRequest,
  type SpendBucket,
} from '@/lib/reports/spend-metrics';
import type { SpendReport } from '@/lib/reports/spend-report';

export const SPEND_ORG = '0a0a0a0a-0000-4000-8000-000000000001';
export function spendFactFixture(overrides: Partial<SpendFact> = {}): SpendFact {
  return {
    id: '10000000-0000-4000-8000-000000000001',
    claimId: '20000000-0000-4000-8000-000000000001',
    contributingFactIds: [],
    measureKind: 'verified_purchase',
    amountMinor: '40000',
    sourceAmountMinor: '40000',
    currency: 'USD',
    exponent: 2,
    sourceAmountBasis: 'gross',
    businessDate: '2026-09-10',
    effectiveDate: '2026-09-10',
    occurredAt: null,
    datePrecision: 'date',
    originalEventId: null,
    productId: null,
    inventoryItemId: null,
    itemName: 'Exam gloves',
    roomId: null,
    buildingId: null,
    supplier: 'Medline',
    category: 'PPE',
    buyerId: null,
    quantity: null,
    unit: null,
    unallocatedMinor: '40000',
    unmatchedMinor: null,
    ...overrides,
  };
}
export const goldenSpendFacts = [
  spendFactFixture(),
  spendFactFixture({
    id: '10000000-0000-4000-8000-000000000002',
    businessDate: '2026-08-20',
    effectiveDate: '2026-08-20',
    amountMinor: '10000',
    sourceAmountMinor: '10000',
    supplier: 'Costco',
    category: 'Food',
  }),
  spendFactFixture({
    id: '10000000-0000-4000-8000-000000000003',
    businessDate: '2026-08-01',
    effectiveDate: '2026-08-01',
    amountMinor: '25000',
    sourceAmountMinor: '25000',
  }),
];

/** Explicit RPC test double. Database semantics are exercised by pgTAP, not this fixture. */
export function spendMetricFixture(
  input: unknown = {
    start: '2026-08-16',
    end: '2026-09-15',
    timezone: 'UTC',
    dateBasis: 'purchase_business_date',
    amountBasis: 'gross',
  },
  facts: SpendFact[] = [],
): SpendMetrics {
  const request = spendRequestSchema.parse(input);
  const rows = facts.filter(
    (fact) => fact.effectiveDate >= request.start && fact.effectiveDate < request.end,
  );
  const buckets: SpendBucket[] = [];
  for (const dimension of ['total', 'supplier', 'category', 'product', 'month'] as const) {
    const groups = new Map<string, SpendFact[]>();
    for (const row of rows) {
      const key =
        dimension === 'total'
          ? null
          : dimension === 'month'
            ? row.effectiveDate.slice(0, 7)
            : dimension === 'product'
              ? row.productId
              : row[dimension];
      const groupKey = JSON.stringify([key, row.currency, row.exponent]);
      groups.set(groupKey, [...(groups.get(groupKey) ?? []), row]);
    }
    for (const [groupKey, group] of groups) {
      const [key] = JSON.parse(groupKey) as [string | null, string, number];
      const knownMinor = group
        .reduce((sum, row) => sum + BigInt(row.amountMinor ?? '0'), 0n)
        .toString();
      const unknownAmountCount = group.filter((row) => row.amountMinor === null).length;
      buckets.push({
        dimension,
        key,
        label: key ?? 'Unallocated',
        currency: group[0]!.currency,
        exponent: group[0]!.exponent,
        knownMinor,
        amountMinor: unknownAmountCount ? null : knownMinor,
        factCount: group.length,
        unknownAmountCount,
        unknownQuantityCount: group.filter((row) => row.quantity === null).length,
        unallocatedMinor: null,
        unmatchedMinor: null,
      });
    }
  }
  return {
    metricVersion: 'spend-metrics-v1',
    contractVersion: 'restock-v2-binding-2026-10-25-draft.1',
    organizationId: SPEND_ORG,
    request,
    view:
      request.dateBasis === 'purchase_business_date'
        ? 'purchase'
        : request.dateBasis === 'payment_settlement_at'
          ? 'cash'
          : 'commitment',
    buckets,
    facts: rows.slice(0, request.pageSize),
    fingerprint: 'a'.repeat(64),
    next: null,
    coverage: {
      complete: true,
      scope: 'recorded_facts',
      sourceCoverage: 'unknown',
      factCount: rows.length,
      excludedFactCount: 0,
      unknownAmountCount: rows.filter((row) => row.amountMinor === null).length,
      unlocatedFactCount: rows.length,
      unverifiedOrganizationCount: 0,
      unverifiedUnknownDateCount: 0,
      pendingReviewCount: 0,
    },
    freshness: {
      analyticsReadAt: '2026-09-14T12:00:00Z',
      latestIngestedAt: null,
      sourceSync: null,
      effectiveThrough: null,
    },
  };
}
export function spendReportFixture(
  facts: SpendFact[] = [],
  now = new Date('2026-09-14T12:00:00Z'),
): SpendReport {
  const window = spendWindow(now);
  const scope: Partial<SpendRequest> = {
    start: window.start,
    end: window.end,
    timezone: 'UTC',
    dateBasis: 'purchase_business_date',
    amountBasis: 'gross',
  };
  return {
    window,
    current: spendMetricFixture(scope, facts),
    previous: spendMetricFixture(
      { ...scope, start: window.previousStart, end: window.start },
      facts,
    ),
    monthly: spendMetricFixture({ ...scope, start: window.monthStart }, facts),
    cash: spendMetricFixture({ ...scope, dateBasis: 'payment_settlement_at' }),
    commitments: spendMetricFixture({ ...scope, dateBasis: 'commitment_at' }),
  };
}
