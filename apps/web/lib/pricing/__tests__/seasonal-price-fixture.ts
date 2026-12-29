import { planReorderBy } from '@/lib/buy-agent/reorder-by';
import type { PriceObservation, PriceSeriesKey } from '../price-opportunity';
import type { SeasonalSnapshot } from '../seasonal-price-candidate';
import { offerFixture, priceRequest } from './price-evidence-fixture';

/** Synthetic source handoff only. None of these prices is merchant history. */
export const seasonalSeries: PriceSeriesKey = {
  organizationId: priceRequest.organizationId,
  productId: priceRequest.productId,
  variant: priceRequest.variant,
  condition: 'new',
  destinationId: priceRequest.destinationId,
  sellerId: 'seller-fixture',
  listingId: 'seasonal-listing',
  baseUnit: 'each',
  packUnits: '12',
  requiredUnits: '13',
  currency: 'USD',
  exponent: 2,
  termsId: 'standard-no-subscription',
  kind: 'quote',
};
export function seasonalPoint(index: number, amount?: string) {
  const observedAt = new Date(Date.UTC(2023, index, 1)).toISOString();
  return {
    id: 'month-' + index,
    evidenceId: 'synthetic-evidence-' + index,
    observedAt,
    availableAt: observedAt,
    series: seasonalSeries,
    deliveredTotal: {
      currency: 'USD',
      exponent: 2,
      amountMinor: amount ?? (index % 2 === 0 ? '1000' : '2000'),
    },
  } satisfies PriceObservation & { availableAt: string };
}
export function seasonalSnapshot(
  point: ReturnType<typeof seasonalPoint>,
  asOf: string,
): SeasonalSnapshot {
  const request = structuredClone(priceRequest);
  request.asOf = asOf;
  // The actual P11 engine supplies all deadlines; this fixture supplies its evidence.
  request.plan = planReorderBy({
    buildingId: request.destinationId,
    buildingName: 'Fixture',
    productKey: request.productId,
    productName: 'Fixture cable',
    onHand: 24,
    hasTarget: true,
    shortfallUnits: 13,
    packSize: 12,
    incoming: [],
    asOf,
    stockReady: true,
    consumption: Array.from({ length: 12 }, (_, i) => ({
      quantityDelta: -5,
      createdAt: new Date(Date.parse(asOf) - (i + 1) * 86400000),
      usage: {
        seriesKey: 'synthetic-stock',
        precision: 'instant' as const,
        subtype: 'internal_consumption' as const,
        window: { start: new Date(Date.parse(asOf) - 60 * 86400000).toISOString(), end: asOf },
        coverage: {
          version: 'consumption-coverage-v1',
          sourceKey: 'synthetic',
          evidenceId: 'synthetic-coverage',
          ownAnalytics: true,
          verifiedFrom: new Date(Date.parse(asOf) - 60 * 86400000).toISOString(),
          verifiedThrough: asOf,
          interruptions: [],
        },
      },
    })),
    lead: { scorecard: null, vendorLeadDays: 2, category: null },
  });
  if (request.plan.status !== 'dated') throw new Error('Expected dated fixture');
  request.maxAgeSeconds = 32 * 86400;
  const offer = offerFixture('seasonal-offer');
  offer.listingId = seasonalSeries.listingId;
  offer.source.evidenceId = point.evidenceId;
  offer.source.observedAt = point.observedAt;
  offer.costs.price = {
    state: 'known',
    amountMinor: point.deliveredTotal.amountMinor,
    basis: 'order',
  };
  offer.costs.shipping.amountMinor = '0';
  offer.costs.tax.amountMinor = '0';
  offer.arrival = {
    earliest: new Date(Date.parse(asOf) + 2 * 86400000).toISOString(),
    latest: new Date(Date.parse(asOf) + 3 * 86400000).toISOString(),
  };
  offer.expiresAt = new Date(Date.parse(asOf) + 86400000).toISOString();
  return { request, offers: [offer], observationId: point.id, availableAt: asOf };
}
export function seasonalFixture() {
  const observations = Array.from({ length: 37 }, (_, i) => seasonalPoint(i));
  const decisions = Array.from({ length: 12 }, (_, i) => {
    const month = 24 + i;
    const at = new Date(Date.UTC(2023, month, 1)).toISOString();
    return {
      before: seasonalSnapshot(
        observations[month - 1]!,
        new Date(Date.parse(at) - 1).toISOString(),
      ),
      after: seasonalSnapshot(observations[month]!, at),
    };
  });
  const asOf = '2026-01-31T23:59:59.999Z';
  return {
    series: seasonalSeries,
    observations,
    asOf,
    decisions,
    current: seasonalSnapshot(observations[36]!, asOf),
  };
}
