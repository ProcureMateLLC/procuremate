import { describe, expect, it } from 'vitest';
import { buildCohort, COHORT_POLICY, cohortQuarter, type CohortBatch } from '../cohort';

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const A = id(1),
  B = id(2),
  C = id(3);
export function cohortFixture(): CohortBatch {
  return {
    quarter: '2026-Q3',
    checkedAt: '2026-10-26T10:00:00Z',
    sourceRevision: id(4),
    organizations: Array.from({ length: 22 }, (_, i) => ({
      organizationId: id(i + 100),
      independentBusinessId: id(i + 200),
      vertical: 'other',
      consentRevision: 1,
      baskets: [
        {
          kind: 'verified_procurement',
          organizationId: id(i + 100),
          purchaseId: id(i + 300),
          businessDate: '2026-09-01',
          productIds: i < 11 ? [A, B] : [C],
          evidenceFactIds: [id(i + 400)],
        },
      ],
      lineage: [
        {
          id: id(i + 400),
          organizationId: id(i + 100),
          parents: [],
          purpose: 'cross_business_procurement',
          crossOrgAllowed: true,
          expiresAt: '2026-11-01T00:00:00Z',
        },
      ],
    })),
  };
}
const now = '2026-10-26T10:00:00Z';
describe('approved local cohort policy; no anonymity or serving approval', () => {
  it('uses fixed closed calendar quarters and the exact approved policy', () => {
    expect(cohortQuarter('2026-Q3', now)).toEqual({ start: '2026-07-01', end: '2026-10-01' });
    expect(() => cohortQuarter('2026-Q4', now)).toThrow();
    expect(() => cohortQuarter('2026-08', now)).toThrow();
    const result = buildCohort(cohortFixture(), now);
    expect(result.policyVersion).toBe(COHORT_POLICY);
    expect(result.segments[0]?.items).toEqual([
      { productIds: [A], reason: 'eligible_industry_procurement' },
      { productIds: [A, B], reason: 'eligible_industry_procurement' },
      { productIds: [B], reason: 'eligible_industry_procurement' },
      { productIds: [C], reason: 'eligible_industry_procurement' },
    ]);
    expect(JSON.stringify(result.segments[0]?.items)).not.toMatch(
      /count|price|buyer|organization|purchaseId/,
    );
  });
  it.each(['missing', 'restricted', 'expired', 'foreign', 'cycle'] as const)(
    'excludes %s original or derived provenance',
    (problem) => {
      const batch = cohortFixture();
      for (const org of batch.organizations.slice(0, 11)) {
        const original = org.lineage[0]!;
        const copy = {
          ...original,
          id: id(Number(original.id.slice(-12)) + 1000),
          parents: [original.id],
        };
        org.lineage.push(copy);
        org.baskets[0]!.evidenceFactIds = [copy.id];
        if (problem === 'missing') org.lineage.shift();
        if (problem === 'restricted') original.crossOrgAllowed = false;
        if (problem === 'expired') original.expiresAt = now;
        if (problem === 'foreign') original.organizationId = id(9999);
        if (problem === 'cycle') original.parents = [copy.id];
      }
      expect(buildCohort(batch, now).segments.flatMap((s) => s.items)).toEqual([]);
    },
  );
  it('counts a verified independent business once, even across accounts and repeated baskets', () => {
    const batch = cohortFixture();
    batch.organizations.forEach((o) => {
      o.independentBusinessId = id(999);
    });
    expect(buildCohort(batch, now).segments.flatMap((s) => s.items)).toEqual([]);
    const repeats = cohortFixture();
    repeats.organizations[0]!.baskets.push({
      ...repeats.organizations[0]!.baskets[0]!,
      purchaseId: id(999),
    });
    expect(buildCohort(repeats, now).segments[0]?.items).toEqual(
      buildCohort(cohortFixture(), now).segments[0]?.items,
    );
  });
  it('suppresses threshold-edge, sparse, unanimous and single-business dominated results', () => {
    const batch = cohortFixture();
    batch.organizations.pop();
    expect(buildCohort(batch, now).segments.flatMap((s) => s.items)).toEqual([]);
    const unanimous = cohortFixture();
    unanimous.organizations.forEach((o) => {
      o.baskets[0]!.productIds = [A];
    });
    expect(buildCohort(unanimous, now).segments.flatMap((s) => s.items)).toEqual([]);
  });
  it('bounds each business to ten products and pairs with order-independent selection', () => {
    const batch = cohortFixture();
    batch.organizations.slice(0, 11).forEach((o) => {
      o.baskets[0]!.productIds = Array.from({ length: 20 }, (_, i) => id(i + 1));
    });
    const forward = buildCohort(batch, now);
    batch.organizations.reverse().forEach((o) => o.baskets[0]!.productIds.reverse());
    expect(buildCohort(batch, now)).toEqual(forward);
    const productItems = forward.segments[0]!.items.filter((x) => x.productIds.length === 1);
    expect(productItems.every((x) => Number(x.productIds[0]!.slice(-12)) <= 10)).toBe(true);
  });
  it('refuses ambiguous identity, duplicate account, arbitrary segment and future rights snapshots', () => {
    const batch = cohortFixture();
    batch.organizations[0]!.independentBusinessId = null;
    expect(buildCohort(batch, now).segments.flatMap((s) => s.items)).toEqual([]);
    expect(() =>
      buildCohort(
        { ...batch, organizations: [...batch.organizations, batch.organizations[1]!] },
        now,
      ),
    ).toThrow();
    expect(() => buildCohort({ ...batch, checkedAt: '2026-10-27T00:00:00Z' }, now)).toThrow();
    expect(() => buildCohort({ ...batch, quarter: 'all-time' }, now)).toThrow();
  });
});
