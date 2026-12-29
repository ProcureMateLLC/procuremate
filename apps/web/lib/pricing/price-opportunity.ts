import { z } from 'zod';
import { assertMoney, assertQuantity, type ExactMoneyV1 } from '@procuremate/shared-types';
import {
  compareDeliveredOffers,
  verifiedPriceTiming,
  type DeliveredComparisonRequest,
} from './delivered-comparison';

const id = z.string().trim().min(1).max(256);
const quantity = z.string().refine((v) => {
  try {
    return assertQuantity(v) !== '0';
  } catch {
    return false;
  }
});
const seriesSchema = z.object({
  organizationId: id,
  productId: id,
  variant: id,
  condition: z.enum(['new', 'used', 'refurbished']),
  destinationId: id,
  sellerId: id,
  listingId: id,
  baseUnit: id,
  packUnits: quantity,
  requiredUnits: quantity,
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(18),
  termsId: id,
  kind: z.enum(['quote', 'paid']),
});
export type PriceSeriesKey = z.infer<typeof seriesSchema>;
export interface PriceObservation {
  id: string;
  evidenceId: string;
  observedAt: string;
  series: PriceSeriesKey;
  deliveredTotal: ExactMoneyV1 | null;
}
const observationSchema = z.object({
  id,
  evidenceId: id,
  observedAt: z.iso.datetime({ offset: true }),
  series: seriesSchema,
  deliveredTotal: z
    .object({ currency: z.string(), exponent: z.number(), amountMinor: z.string() })
    .nullable(),
});
const keyOf = (series: PriceSeriesKey) => JSON.stringify(seriesSchema.parse(series));
const monthNumber = (at: string) => {
  const d = new Date(at);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};
const monthLabel = (n: number) =>
  `${Math.floor(n / 12)
    .toString()
    .padStart(4, '0')}-${((n % 12) + 1).toString().padStart(2, '0')}`;

/** Descriptive evidence from the existing source stores, not a second price-history store.
 * Caller must provide verified C15 lineage; an invoice-like source string is insufficient.
 * Unknowns, conflicting revisions and future observations never become chart points. */
export function inspectComparablePriceHistory(
  series: PriceSeriesKey,
  raw: readonly unknown[],
  asOf: string,
) {
  const key = keyOf(series);
  const clock = z.iso.datetime({ offset: true }).parse(asOf);
  const excluded = {
    invalid: 0,
    differentSeries: 0,
    future: 0,
    unknownPrice: 0,
    duplicate: 0,
    conflict: 0,
  };
  const points = new Map<string, PriceObservation>(),
    conflicts = new Set<string>();
  for (const value of raw) {
    const parsed = observationSchema.safeParse(value);
    if (!parsed.success) {
      excluded.invalid++;
      continue;
    }
    const point = parsed.data;
    if (keyOf(point.series) !== key) {
      excluded.differentSeries++;
      continue;
    }
    if (Date.parse(point.observedAt) > Date.parse(clock)) {
      excluded.future++;
      continue;
    }
    try {
      if (!point.deliveredTotal) throw new Error('unknown');
      const m = assertMoney(point.deliveredTotal);
      if (
        BigInt(m.amountMinor) < 0n ||
        m.currency !== series.currency ||
        m.exponent !== series.exponent
      )
        throw new Error('incomparable');
    } catch {
      excluded.unknownPrice++;
      continue;
    }
    if (conflicts.has(point.id)) {
      excluded.conflict++;
      continue;
    }
    const prior = points.get(point.id);
    if (prior) {
      if (JSON.stringify(prior) === JSON.stringify(point)) excluded.duplicate++;
      else {
        points.delete(point.id);
        conflicts.add(point.id);
        excluded.conflict += 2;
      }
    } else points.set(point.id, point);
  }
  const sorted = [...points.values()].sort(
    (a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt) || a.id.localeCompare(b.id),
  );
  const observed = new Set(sorted.map((p) => monthNumber(p.observedAt)));
  const first = sorted[0],
    last = sorted.at(-1);
  const from = first ? monthNumber(first.observedAt) : null,
    through = last ? monthNumber(last.observedAt) : null;
  const missingMonths: string[] = [];
  // Bound the explanatory output without fabricating a denominator or omitting a gap silently.
  const spanMonths = from !== null && through !== null ? through - from + 1 : 0;
  if (spanMonths > 1200) throw new Error('Price evidence range exceeds supported analysis window');
  if (from !== null && through !== null)
    for (let n = from; n <= through; n++) if (!observed.has(n)) missingMonths.push(monthLabel(n));
  return {
    version: 'comparable-price-history-v1' as const,
    series: seriesSchema.parse(series),
    asOf: clock,
    points: sorted,
    excluded,
    coverage: {
      firstObservedAt: first?.observedAt ?? null,
      lastObservedAt: last?.observedAt ?? null,
      observedMonths: observed.size,
      spanMonths,
      missingMonths,
    },
  };
}
export type ComparablePriceHistory = ReturnType<typeof inspectComparablePriceHistory>;

export function hasVerifiedPurchaseNeed(request: DeliveredComparisonRequest): boolean {
  const units = request.plan?.suggested?.units;
  return (
    typeof units === 'number' &&
    Number.isFinite(units) &&
    units > 0 &&
    request.plan?.nextAction !== 'set_target'
  );
}

/** Seasonal activation is deliberately unavailable pending H-PRICE-POLICY and actual
 * comparable source coverage/holdout. This is a fail-closed decision, not an invented
 * forecast. Due purchasing reuses P11 and exact delivered comparison independently. */
export function assessPriceOpportunity(
  request: DeliveredComparisonRequest,
  offers: readonly unknown[],
  history: ComparablePriceHistory,
) {
  const comparison = compareDeliveredOffers(request, offers);
  const timing = verifiedPriceTiming(request);
  const reasons: string[] = [];
  const s = history.series;
  if (
    s.organizationId !== request.organizationId ||
    s.productId !== request.productId ||
    s.variant !== request.variant ||
    s.destinationId !== request.destinationId ||
    s.baseUnit !== request.baseUnit ||
    s.requiredUnits !== request.requiredUnits ||
    s.condition !== request.condition ||
    s.currency !== request.currency ||
    s.exponent !== request.exponent ||
    history.asOf !== request.asOf
  )
    reasons.push('history_scope_mismatch');
  if (!timing) reasons.push('timing_unverified');
  if (!hasVerifiedPurchaseNeed(request)) reasons.push('purchase_need_unverified');
  if (!comparison.bestOfferId) reasons.push('no_comparable_delivered_offer');
  const due = timing !== null && timing.orderBy <= Date.parse(request.asOf);
  const action = reasons.length === 0 && due ? ('buy_now' as const) : ('unavailable' as const);
  if (!reasons.length) reasons.push(due ? 'order_due' : 'seasonal_policy_pending');
  return {
    version: 'price-opportunity-v1' as const,
    action,
    reasons,
    comparison,
    history: reasons.includes('history_scope_mismatch') ? null : history,
    orderBy: timing ? new Date(timing.orderBy).toISOString() : null,
    forecast: null,
    holdout: null,
  };
}
