import { describe, expect, it } from 'vitest';
import { spendFactFixture, SPEND_ORG } from '@/tests/fixtures/spend-metrics';
import {
  buildCoPurchaseSuggestions,
  buildProcurementBaskets,
  coPurchaseAggregate,
  evaluateCoPurchases,
  type CoPurchaseCompatibility,
  type CoPurchasePolicy,
  type ProcurementBasket,
} from '../co-purchase';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = id(1),
  B = id(2),
  C = id(3);
const policy: CoPurchasePolicy = {
  version: 'fixture-5-3-lift1-v1',
  window: { start: '2025-01-01', end: '2025-02-01' },
  minimumSeedBaskets: 5,
  minimumPairBaskets: 3,
  minimumLift: { numerator: 1, denominator: 1 },
  limit: 3,
  maxPerDiversityGroup: 1,
};
const compatibility: CoPurchaseCompatibility = {
  organizationId: SPEND_ORG,
  version: 'explicit-P23-test-double',
  checkedAt: '2025-01-01T00:00:00Z',
  expiresAt: '2026-01-01T00:00:00Z',
  pairs: [
    { seedId: A, productId: B, diversityKey: 'B', evidenceId: 'fixture-B' },
    { seedId: A, productId: C, diversityKey: 'C', evidenceId: 'fixture-C' },
  ],
};
const basket = (n: number, productIds: string[], date = '2025-01-15'): ProcurementBasket => ({
  kind: 'verified_procurement',
  organizationId: SPEND_ORG,
  purchaseId: id(100 + n),
  businessDate: date,
  productIds,
  evidenceFactIds: [id(1000 + n)],
});
const baskets = [
  basket(1, [A, B]),
  basket(2, [A, B]),
  basket(3, [A, B]),
  basket(4, [A, C]),
  basket(5, [A, C]),
  basket(6, [B]),
  basket(7, [C]),
  basket(8, [C]),
  basket(9, [C]),
  basket(10, [C]),
];
const suggest = (
  rows = baskets,
  extra: Partial<Parameters<typeof buildCoPurchaseSuggestions>[0]> = {},
) =>
  buildCoPurchaseSuggestions({
    organizationId: SPEND_ORG,
    baskets: rows,
    seedIds: [A],
    policy,
    compatibility,
    now: '2025-02-02T00:00:00Z',
    ...extra,
  });
function facts(rows = baskets) {
  let n = 0;
  return rows.flatMap((b) =>
    b.productIds.map((p) =>
      spendFactFixture({
        id: id(10000 + n++),
        claimId: b.purchaseId,
        productId: p,
        inventoryItemId: id(20000 + Number(p.slice(-5))),
        businessDate: b.businessDate,
        effectiveDate: b.businessDate,
        sourceAmountMinor: '100',
        amountMinor: '100',
      }),
    ),
  );
}

describe('procurement association evidence', () => {
  it('computes exact support/confidence/lift with one count per item/purchase', () => {
    const rows = baskets.map((b) => ({ ...b, productIds: [...b.productIds, ...b.productIds] }));
    expect(suggest(rows)).toHaveLength(1);
    expect(suggest(rows)[0]).toMatchObject({
      productId: B,
      counts: { baskets: 10, seed: 5, candidate: 4, together: 3 },
      support: { numerator: '3', denominator: '10' },
      confidence: { numerator: '3', denominator: '5' },
      lift: { numerator: '3', denominator: '2' },
      evidencePurchaseIds: [id(101), id(102), id(103)],
    });
    expect(suggest(rows)[0]?.explanation).toBe(
      'Your team bought these exact products together in 3 of 5 eligible mapped purchases containing the selected product, from 2025-01-01 to 2025-02-01 (end excluded).',
    );
  });
  it('suppresses rare high lift and exactly unit lift', () => {
    expect(
      suggest([basket(1, [A, B]), ...Array.from({ length: 99 }, (_, n) => basket(n + 2, [C]))]),
    ).toEqual([]);
    expect(
      suggest([basket(1, [A, B]), basket(2, [A, B]), basket(3, [A, B])], {
        policy: { ...policy, minimumSeedBaskets: 3 },
      }),
    ).toEqual([]);
  });
  it('builds baskets from original financial claims and excludes payments/accepted intent', () => {
    const rows = facts();
    const first = rows[0]!;
    rows.push(
      { ...first, id: id(7000) },
      { ...first, id: id(7001), measureKind: 'cash_settlement', sourceAmountBasis: 'cash' },
      { ...first, id: id(7002), measureKind: 'order_commitment' },
    );
    const built = buildProcurementBaskets(SPEND_ORG, rows, '2025-02-01');
    expect(built.map((b) => ({ ...b, evidenceFactIds: [] }))).toEqual(
      baskets.map((b) => ({ ...b, evidenceFactIds: [] })),
    );
    expect(built[0]?.evidenceFactIds).toEqual([id(7000), id(10000), id(10001)]);
    const consumer = { ...first, id: id(7003), measureKind: 'customer_sale' };
    expect(() => buildProcurementBaskets(SPEND_ORG, [consumer as never], '2025-02-01')).toThrow();
    expect(() => suggest([{ ...basket(1, [A, B]), kind: 'customer_sale' } as never])).toThrow();
  });
  it('removes fully credited products; partial credit is one purchase, never another basket', () => {
    const rows = facts(),
      original = rows.find((f) => f.claimId === id(101) && f.productId === B)!;
    const credit = {
      ...original,
      id: id(7004),
      claimId: id(9000),
      originalEventId: original.id,
      measureKind: 'supplier_credit' as const,
      sourceAmountMinor: '-100',
      amountMinor: '-100',
    };
    expect(suggest(buildProcurementBaskets(SPEND_ORG, [...rows, credit], '2025-02-01'))).toEqual(
      [],
    );
    expect(
      suggest(
        buildProcurementBaskets(
          SPEND_ORG,
          [...rows, { ...credit, sourceAmountMinor: '-50', amountMinor: '-50' }],
          '2025-02-01',
        ),
      )[0]?.counts.together,
    ).toBe(3);
  });
  it('refuses missing/cyclic or duplicate financial lineage', () => {
    const first = facts()[0]!;
    expect(() => buildProcurementBaskets(SPEND_ORG, [first, first], '2025-02-01')).toThrow(
      'Duplicate',
    );
    expect(() =>
      buildProcurementBaskets(SPEND_ORG, [{ ...first, originalEventId: id(999) }], '2025-02-01'),
    ).toThrow('Incomplete');
    expect(() =>
      buildProcurementBaskets(SPEND_ORG, [{ ...first, originalEventId: first.id }], '2025-02-01'),
    ).toThrow('Cyclic');
  });
  it('does not equate exact variants or offer a hidden/already presented product', () => {
    expect(
      suggest(baskets, {
        compatibility: {
          ...compatibility,
          pairs: [{ ...compatibility.pairs[0]!, productId: id(9) }],
        },
      }),
    ).toEqual([]);
    expect(suggest(baskets, { hiddenProductIds: [B] })).toEqual([]);
    expect(suggest(baskets, { alreadyPresentedProductIds: [B] })).toEqual([]);
    expect(suggest(baskets, { compatibility: { ...compatibility, pairs: [] } })).toEqual([]);
  });
  it('rejects other organizations, duplicate baskets, stale/future compatibility and future windows', () => {
    expect(() => suggest([...baskets, { ...basket(50, [A, B]), organizationId: id(999) }])).toThrow(
      'tenant',
    );
    expect(() => suggest([...baskets, baskets[0]!])).toThrow('Duplicate');
    expect(() =>
      suggest(baskets, { compatibility: { ...compatibility, organizationId: id(999) } }),
    ).toThrow('tenant');
    expect(() =>
      suggest(baskets, { compatibility: { ...compatibility, expiresAt: '2025-01-01T00:00:00Z' } }),
    ).toThrow('Fresh');
    expect(() =>
      suggest(baskets, { compatibility: { ...compatibility, checkedAt: '2025-04-01T00:00:00Z' } }),
    ).toThrow('Fresh');
    expect(() => suggest(baskets, { now: '2025-01-15T00:00:00Z' })).toThrow('completed');
  });
  it('applies bounded diversity after evidence ordering and deduplicates multiple seeds', () => {
    const loose = {
      ...policy,
      minimumPairBaskets: 1,
      minimumLift: { numerator: 0, denominator: 1 },
    };
    expect(
      suggest(baskets, {
        policy: loose,
        compatibility: {
          ...compatibility,
          pairs: compatibility.pairs.map((p) => ({ ...p, diversityKey: 'same' })),
        },
      }).map((s) => s.productId),
    ).toEqual([B]);
    expect(
      suggest(baskets, {
        policy: loose,
        seedIds: [A, C],
        compatibility: {
          ...compatibility,
          pairs: [
            ...compatibility.pairs,
            { seedId: C, productId: B, diversityKey: 'B', evidenceId: 'fixture-CB' },
          ],
        },
      }).map((s) => s.productId),
    ).toEqual([B]);
  });
  it('is invariant to record/item order and repeated lines across many permutations', () => {
    const expected = suggest();
    for (let n = 0; n < 30; n++) {
      const shifted = [...baskets.slice(n % 10), ...baskets.slice(0, n % 10)]
        .reverse()
        .map((b) => ({ ...b, productIds: [...b.productIds, ...b.productIds].reverse() }));
      expect(suggest(shifted)).toEqual(expected);
    }
  });
  it('cold start yields no invented claims or synthetic popularity', () => {
    expect(suggest([])).toEqual([]);
    expect(suggest(baskets, { seedIds: [id(999)] })).toEqual([]);
  });
  it('zero known quantity is not a purchase of that product', () => {
    const first = facts()[0]!;
    expect(buildProcurementBaskets(SPEND_ORG, [{ ...first, quantity: '0' }], '2025-02-01')).toEqual(
      [],
    );
  });
  it('refuses oversized aggregate preparation without returning a partial cohort', () => {
    expect(() =>
      coPurchaseAggregate(
        SPEND_ORG,
        [
          basket(
            1,
            Array.from({ length: 101 }, (_, i) => id(i + 1)),
          ),
        ],
        policy.window,
      ),
    ).toThrow('too large');
  });
  it('prepares only scoped diagnostic counts, without buyer, price, invoices or cross-org rights', () => {
    const aggregate = coPurchaseAggregate(SPEND_ORG, baskets, policy.window);
    expect(aggregate).toMatchObject({
      basketCount: 10,
      crossOrgEligible: false,
      purpose: 'own_org_diagnostic',
      pairs: [
        { productA: A, productB: B, baskets: 3 },
        { productA: A, productB: C, baskets: 2 },
      ],
    });
    expect(JSON.stringify(aggregate)).not.toMatch(/buyer|amount|evidenceFactIds|purchaseId/);
  });
  it('evaluates future baskets only as holdout against repeat and explicitly supplied curated baselines', () => {
    const input = {
      organizationId: SPEND_ORG,
      baskets: [...baskets, basket(20, [A, B], '2025-02-10'), basket(21, [A, C], '2025-02-15')],
      policy: { ...policy, limit: 1 },
      cutoff: '2025-02-01',
      holdoutEnd: '2025-03-01',
      compatibility,
      curatedProductIds: [B],
    };
    const result = evaluateCoPurchases(input);
    expect(result).toMatchObject({
      trainingBaskets: 10,
      holdoutBaskets: 2,
      cases: 2,
      relevant: 2,
      metrics: {
        association: { hits: 1, offered: 2 },
        repeat: { hits: 1, offered: 2 },
        curated: { hits: 1, offered: 2 },
      },
      servingValidated: false,
    });
    expect(
      evaluateCoPurchases({
        ...input,
        baskets: [
          ...input.baskets,
          ...Array.from({ length: 30 }, (_, n) => basket(n + 100, [A, B], '2025-04-01')),
        ],
      }),
    ).toEqual(result);
  });
});
