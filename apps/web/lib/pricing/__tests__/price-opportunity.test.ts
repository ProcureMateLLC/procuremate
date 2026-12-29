import { describe, it, expect } from 'vitest';
import {
  assessPriceOpportunity,
  inspectComparablePriceHistory,
  type PriceSeriesKey,
  type PriceObservation,
} from '../price-opportunity';
import { offerFixture, priceRequest } from './price-evidence-fixture';

const series: PriceSeriesKey = {
  organizationId: priceRequest.organizationId,
  productId: priceRequest.productId,
  variant: priceRequest.variant,
  condition: 'new',
  destinationId: priceRequest.destinationId,
  sellerId: 'seller-fixture',
  listingId: 'listing-fixture',
  baseUnit: 'each',
  packUnits: '12',
  requiredUnits: '13',
  currency: 'USD',
  exponent: 2,
  termsId: 'standard-no-subscription',
  kind: 'quote',
};
const observation = (id: string, observedAt: string): PriceObservation => ({
  id,
  evidenceId: `evidence-${id}`,
  observedAt,
  series,
  deliveredTotal: { currency: 'USD', exponent: 2, amountMinor: '2500' },
});
describe('comparable price evidence and purchasing deadlines', () => {
  it('keeps three real monthly observations unchanged and never invents annual points or prediction', () => {
    const points = [
      observation('a', '2026-08-01T00:00:00Z'),
      observation('b', '2026-09-01T00:00:00Z'),
      observation('c', '2026-10-01T00:00:00Z'),
    ];
    const history = inspectComparablePriceHistory(series, points, priceRequest.asOf);
    expect(history.points).toEqual(points);
    expect(history.coverage).toMatchObject({ observedMonths: 3, spanMonths: 3, missingMonths: [] });
    const result = assessPriceOpportunity(priceRequest, [offerFixture()], history);
    expect(result.action).toBe('unavailable');
    expect(result.reasons).toContain('seasonal_policy_pending');
    expect(result.forecast).toBeNull();
    expect(result.holdout).toBeNull();
  });
  it('separates paid prices, currency, pack, seller and terms and excludes future points before analysis', () => {
    const base = observation('base', '2026-09-01T00:00:00Z');
    const points = [
      base,
      ...[
        { kind: 'paid' },
        { currency: 'EUR' },
        { packUnits: '1' },
        { sellerId: 'other' },
        { termsId: 'subscription' },
      ].map((patch, i) => ({ ...base, id: `wrong-${i}`, series: { ...series, ...patch } })),
      { ...base, id: 'future', observedAt: '2027-01-01T00:00:00Z' },
    ];
    const history = inspectComparablePriceHistory(series, points, priceRequest.asOf);
    expect(history.points).toEqual([base]);
    expect(history.excluded).toMatchObject({ differentSeries: 5, future: 1 });
  });
  it('removes conflicting repeated IDs and reports missing months without synthesizing observations', () => {
    const a = observation('a', '2026-08-01T00:00:00Z');
    const c = observation('c', '2026-10-01T00:00:00Z');
    const history = inspectComparablePriceHistory(series, [a, a, c], priceRequest.asOf);
    expect(history.points).toEqual([a, c]);
    expect(history.coverage.missingMonths).toEqual(['2026-09']);
    expect(
      inspectComparablePriceHistory(
        series,
        [a, { ...a, deliveredTotal: { ...a.deliveredTotal!, amountMinor: '1' } }],
        priceRequest.asOf,
      ).points,
    ).toEqual([]);
  });
  it('uses P11 order-by including lead/buffer/incoming; seasonal absence cannot push beyond it', () => {
    const plan = structuredClone(priceRequest.plan!);
    if (plan.status !== 'dated') throw new Error('fixture plan');
    plan.daysUntilOrder = 0;
    const history = inspectComparablePriceHistory(series, [], priceRequest.asOf);
    expect(
      assessPriceOpportunity({ ...priceRequest, plan }, [offerFixture()], history),
    ).toMatchObject({ action: 'buy_now', reasons: ['order_due'], forecast: null });
    expect(
      assessPriceOpportunity({ ...priceRequest, plan: null }, [offerFixture()], history).action,
    ).toBe('unavailable');
    const other = { ...history, series: { ...series, organizationId: 'other' } };
    expect(
      assessPriceOpportunity({ ...priceRequest, plan }, [offerFixture()], other).history,
    ).toBeNull();
    expect(
      assessPriceOpportunity(
        { ...priceRequest, plan: { ...plan, suggested: null } },
        [offerFixture()],
        history,
      ).reasons,
    ).toContain('purchase_need_unverified');
    expect(
      assessPriceOpportunity({ ...priceRequest, plan }, [offerFixture()], other).reasons,
    ).toContain('history_scope_mismatch');
    plan.suggested!.units = Number.NaN;
    expect(
      assessPriceOpportunity({ ...priceRequest, plan }, [offerFixture()], history).reasons,
    ).toContain('purchase_need_unverified');
  });
});
