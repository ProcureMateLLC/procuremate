import { z } from 'zod';
import { convertQuantity } from '@procuremate/shared-types';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import type { SpendFact } from '@/lib/reports/spend-metrics';
import {
  compareDeliveredOffers,
  verifiedPriceTiming,
  deliveredOfferSchema,
  type DeliveredComparisonRequest,
  type DeliveredOffer,
} from './delivered-comparison';
import { assessPriceOpportunity, type PriceSeriesKey } from './price-opportunity';
import { evaluateSeasonalPriceCandidate, type SeasonalSnapshot } from './seasonal-price-candidate';

export const PRICE_ANALYSIS_VERSION = 'price-analysis-v1';
export interface StoredPriceEvidence {
  id: string;
  comparison_evidence: unknown;
}
export interface LegacyPriceObservation {
  id: string;
  quotedAt: string;
  availableAt: string;
  currency: string;
  unitPrice: string;
  packSize: number;
  supplier: string;
  sourceUrl: string | null;
}
export interface PaymentAllocation {
  spend_event_id: string;
  related_event_id: string | null;
  amount: string;
}
const instant = z.iso.datetime({ offset: true });
const requestSchema = z.object({
  organizationId: z.string(),
  productId: z.string(),
  variant: z.string(),
  condition: z.enum(['new', 'used', 'refurbished']),
  destinationId: z.string(),
  baseUnit: z.string(),
  requiredUnits: z.string().regex(/^[1-9]\d*$/),
  currency: z.string(),
  exponent: z.number().int(),
  asOf: instant,
  maxAgeSeconds: z.number().positive(),
  // The only writer retains the actual P11 output. A malformed older receipt is excluded below.
  plan: z.custom<ReorderByPlan | null>(
    (value) =>
      value === null ||
      (typeof value === 'object' && value !== null && 'status' in value && 'evidence' in value),
  ),
});
const retainedSchema = z.object({
  version: z.literal('stored-comparison-v1'),
  offer: deliveredOfferSchema,
  request: requestSchema,
  availableAt: instant,
});

/** Exact commercial terms only; prices and observation dates are not series identity. */
function seriesFor(
  offer: DeliveredOffer,
  request: DeliveredComparisonRequest,
): PriceSeriesKey | null {
  const packUnits = convertQuantity('1', offer.purchaseUnit, request.baseUnit, offer.conversion);
  if (!packUnits) return null;
  return {
    organizationId: offer.organizationId,
    productId: offer.productId,
    variant: offer.variant,
    condition: offer.condition,
    destinationId: offer.destinationId,
    sellerId: offer.sellerId,
    listingId: offer.listingId,
    baseUnit: request.baseUnit,
    packUnits,
    requiredUnits: request.requiredUnits,
    currency: offer.currency,
    exponent: offer.exponent,
    kind: 'quote',
    termsId: JSON.stringify([
      'terms-v1',
      ...(['destination', 'membership', 'subscription', 'discount'] as const).map(
        (key) => offer.eligibility[key][0],
      ),
      offer.requiresMembership,
      offer.requiresSubscription,
      offer.quotedPacks,
      ...(['price', 'shipping', 'tax', 'fees', 'discount'] as const).map((key) =>
        offer.costs[key].basis === 'per_pack' ? 'p' : 'o',
      ),
    ]),
  };
}

/** Payments remain a separate measure. A purchase document alone never proves payment. */
export function paymentSupportedHistory(
  purchases: readonly SpendFact[],
  cash: readonly SpendFact[],
  allocations: readonly PaymentAllocation[],
) {
  const allowedCash = new Map(cash.map((fact) => [fact.id, fact]));
  return purchases.map((purchase) => {
    let supported = 0n;
    const evidenceIds: string[] = [];
    for (const allocation of allocations) {
      const payment = allowedCash.get(allocation.spend_event_id);
      if (
        allocation.related_event_id !== purchase.id ||
        !payment ||
        !['cash_settlement', 'cash_refund'].includes(payment.measureKind) ||
        payment.currency !== purchase.currency ||
        payment.exponent !== purchase.exponent ||
        !/^-?\d+$/.test(allocation.amount)
      )
        continue;
      supported += BigInt(allocation.amount);
      evidenceIds.push(payment.id);
    }
    const hasRevisions =
      purchases.some((fact) => fact.originalEventId === purchase.id) ||
      purchase.originalEventId !== null;
    const paid =
      purchase.measureKind === 'verified_purchase' &&
      purchase.amountMinor !== null &&
      BigInt(purchase.amountMinor) > 0n &&
      supported === BigInt(purchase.amountMinor) &&
      !hasRevisions;
    return {
      id: purchase.id,
      date: purchase.businessDate,
      supplier: purchase.supplier,
      kind: purchase.measureKind,
      amountMinor: purchase.amountMinor,
      currency: purchase.currency,
      exponent: purchase.exponent,
      quantity: purchase.quantity,
      unit: purchase.unit,
      payment: paid
        ? ('supported' as const)
        : evidenceIds.length
          ? ('partial_or_adjusted' as const)
          : ('unknown' as const),
      supportedPaymentMinor: evidenceIds.length ? supported.toString() : null,
      paymentEvidenceIds: [...new Set(evidenceIds)],
      // Allocation support is real; it does not invent the missing supplier terms/pack provenance.
      comparisonState: 'insufficient_evidence' as const,
      comparisonReason:
        'Complete historical listing, pack, delivery location and commercial terms are not established by these financial facts alone.',
    };
  });
}

/** Presentation adapter: all quantities, totals, timing and holdout calculations stay in existing engines. */
export function buildPriceAnalysis(input: {
  organizationId: string;
  productId: string;
  destinationId: string;
  asOf: string;
  plan: ReorderByPlan | null;
  requiredUnits: string | null;
  stored: readonly StoredPriceEvidence[];
  legacy: LegacyPriceObservation[];
  purchases: readonly SpendFact[];
  cash: readonly SpendFact[];
  allocations: readonly PaymentAllocation[];
  financialAccess: 'available' | 'restricted';
}) {
  let excluded = 0;
  const accepted = input.stored.flatMap((row) => {
    const parsed = retainedSchema.safeParse(row.comparison_evidence);
    if (!parsed.success) {
      excluded++;
      return [];
    }
    const p = parsed.data;
    if (
      p.offer.organizationId !== input.organizationId ||
      p.request.organizationId !== input.organizationId ||
      p.offer.productId !== input.productId ||
      p.request.productId !== input.productId ||
      p.offer.destinationId !== input.destinationId ||
      p.request.destinationId !== input.destinationId ||
      Date.parse(p.availableAt) > Date.parse(input.asOf) ||
      Date.parse(p.offer.source.observedAt) > Date.parse(p.availableAt)
    ) {
      excluded++;
      return [];
    }
    try {
      const series = seriesFor(p.offer, p.request);
      if (!series) {
        excluded++;
        return [];
      }
      const historic = compareDeliveredOffers(p.request, [p.offer]).rows[0];
      const observation = {
        id: row.id,
        evidenceId: p.offer.source.evidenceId,
        observedAt: p.offer.source.observedAt,
        availableAt: p.availableAt,
        series,
        deliveredTotal: historic?.eligible ? historic.total : null,
      };
      return [{ ...p, id: row.id, series, observation }];
    } catch {
      excluded++;
      return [];
    }
  });
  const groups = new Map<string, typeof accepted>();
  for (const point of accepted) {
    const key = JSON.stringify(point.series);
    groups.set(key, [...(groups.get(key) ?? []), point]);
  }
  const series = [...groups.values()].map((points) => {
    points.sort((a, b) => a.availableAt.localeCompare(b.availableAt));
    const newest = points.at(-1)!;
    const snapshot = (point: (typeof points)[number]): SeasonalSnapshot => ({
      request: point.request,
      offers: [point.offer],
      observationId: point.id,
      availableAt: point.availableAt,
    });
    // Only retained original decision contexts qualify; never recreate historical stock from today's count.
    const decisions = points.map((before) => {
      const date = new Date(before.request.asOf);
      const nextMonth = new Date(
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
      ).toISOString();
      const after = points.find((p) => Date.parse(p.request.asOf) === Date.parse(nextMonth));
      return { before: snapshot(before), ...(after ? { after: snapshot(after) } : {}) };
    });
    const evaluation = evaluateSeasonalPriceCandidate({
      series: newest.series,
      observations: points.map((p) => p.observation),
      asOf: input.asOf,
      decisions,
    });
    const request = {
      ...newest.request,
      asOf: input.asOf,
      plan: input.plan,
      requiredUnits: input.requiredUnits ?? newest.request.requiredUnits,
    };
    return {
      key: JSON.stringify(newest.series),
      identity: newest.series,
      observations: points.map((p) => ({
        ...p.observation,
        costs: p.offer.costs,
        arrival: p.offer.arrival,
        sourceUrl: p.offer.source.url,
      })),
      evaluation,
      opportunity: assessPriceOpportunity(request, [newest.offer], evaluation.history),
    };
  });
  // Compare every seller of the same confirmed variant/currency/condition/unit together, not one winner per seller.
  const offers = new Map<string, (typeof accepted)[number]>();
  for (const point of accepted) {
    const key = JSON.stringify([
      point.offer.listingId,
      point.offer.sellerId,
      point.offer.condition,
      point.offer.currency,
      point.offer.exponent,
      point.offer.purchaseUnit,
      point.series.packUnits,
      point.series.termsId,
    ]);
    const previous = offers.get(key);
    if (!previous || point.offer.source.observedAt > previous.offer.source.observedAt)
      offers.set(key, point);
  }
  const comparisons = new Map<string, typeof accepted>();
  for (const point of offers.values()) {
    const key = JSON.stringify([
      point.offer.variant,
      point.offer.currency,
      point.offer.exponent,
      point.offer.condition,
      point.request.baseUnit,
    ]);
    comparisons.set(key, [...(comparisons.get(key) ?? []), point]);
  }
  return {
    version: PRICE_ANALYSIS_VERSION,
    asOf: input.asOf,
    requiredUnits: input.requiredUnits,
    orderBy: (() => {
      const request = accepted[0]?.request;
      const timing = request
        ? verifiedPriceTiming({ ...request, asOf: input.asOf, plan: input.plan })
        : null;
      return timing ? new Date(timing.orderBy).toISOString() : null;
    })(),
    comparisons: [...comparisons.values()].map((points) => {
      const first = points[0]!;
      const request = {
        ...first.request,
        plan: input.plan,
        asOf: input.asOf,
        requiredUnits: input.requiredUnits ?? first.request.requiredUnits,
      };
      return {
        request,
        offers: points.map((p) => p.offer),
        result: input.requiredUnits
          ? compareDeliveredOffers(
              request,
              points.map((p) => p.offer),
            )
          : null,
      };
    }),
    legacyQuotes: input.legacy,
    financialAccess: input.financialAccess,
    purchaseHistory: paymentSupportedHistory(input.purchases, input.cash, input.allocations),
    series,
    excluded,
    seasonalState: series.some((s) => s.evaluation.state === 'evaluated')
      ? ('evaluated' as const)
      : ('insufficient_evidence' as const),
    customerAdvice: 'disabled' as const,
    automaticOrderingEligible: false as const,
  };
}
export type PriceAnalysis = ReturnType<typeof buildPriceAnalysis>;
