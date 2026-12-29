import { z } from 'zod';
import { convertQuantity } from '@procuremate/shared-types';
import {
  compareDeliveredOffers,
  deliveredOfferSchema,
  verifiedPriceTiming,
  type DeliveredComparisonRequest,
} from './delivered-comparison';
import {
  inspectComparablePriceHistory,
  hasVerifiedPurchaseNeed,
  type PriceObservation,
  type PriceSeriesKey,
} from './price-opportunity';

/** Provisional evaluation settings only. No caller can turn these into purchasing authority. */
export const SEASONAL_CANDIDATE_POLICY = Object.freeze({
  version: 'restock-seasonal-candidate-v1',
  status: 'provisional_evaluation',
  trainingMonths: 24,
  holdoutMonths: 12,
  minimumObservedMonthsPerYear: 10,
  minimumTrainingObservationsPerCalendarMonth: 2,
  minimumHoldoutWaits: 3,
  minimumPredictedReductionPercent: 5,
} as const);

export interface SeasonalSnapshot {
  request: DeliveredComparisonRequest;
  offers: readonly unknown[];
  observationId: string;
  /** When this complete historical price/stock snapshot was available, not a backdated label. */
  availableAt: string;
}
export interface SeasonalCandidateInput {
  series: PriceSeriesKey;
  /** Every point must also carry availableAt: when the source made it knowable.
   * Original event date alone cannot prevent late-import/revision leakage. */
  observations: readonly unknown[];
  asOf: string;
  decisions: readonly { before: SeasonalSnapshot; after?: SeasonalSnapshot }[];
  current?: SeasonalSnapshot;
}
interface FractionalMinor {
  numeratorMinor: string;
  denominator: string;
}
interface CandidateMonth {
  month: string;
  decisionAt: string;
  prediction: FractionalMinor | null;
  trainingEvidenceIds: string[];
  baselineEvidenceId: string | null;
  actualEvidenceId: string | null;
  candidateErrorTwiceMinor: string | null;
  baselineErrorTwiceMinor: string | null;
  localAction: 'wait_candidate' | 'buy_now' | 'unavailable';
  reasons: string[];
  buyNowMinor: string | null;
  candidateCostMinor: string | null;
}
const metadataSchema = z
  .object({
    id: z.string(),
    observedAt: z.iso.datetime({ offset: true }),
    availableAt: z.iso.datetime({ offset: true }),
  })
  .passthrough();
const monthOf = (at: string) => new Date(at).getUTCFullYear() * 12 + new Date(at).getUTCMonth();
const monthStart = (n: number) => new Date(Date.UTC(Math.floor(n / 12), n % 12, 1)).toISOString();
const label = (n: number) => monthStart(n).slice(0, 7);
const amount = (p: PriceObservation) => BigInt(p.deliveredTotal!.amountMinor);
const abs = (n: bigint) => (n < 0n ? -n : n);
function medianTwice(points: readonly PriceObservation[]) {
  const values = points.map(amount).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!;
}
const reductionQualifies = (predictedTwice: bigint, current: bigint) =>
  current > 0n &&
  predictedTwice * 100n <=
    current * 2n * BigInt(100 - SEASONAL_CANDIDATE_POLICY.minimumPredictedReductionPercent);

/** Local retrospective evaluation. It has no IO, rights upgrader, source normalizer,
 * stock writer or executor. Histories and historical P11 snapshots must be supplied
 * by their real producers before any integrated evidence claim can be made. */
export function evaluateSeasonalPriceCandidate(input: SeasonalCandidateInput) {
  const asOf = z.iso.datetime({ offset: true }).parse(input.asOf);
  let excludedAvailability = 0;
  const observations = input.observations.flatMap((raw) => {
    const parsed = metadataSchema.safeParse(raw);
    if (
      !parsed.success ||
      Date.parse(parsed.data.availableAt) < Date.parse(parsed.data.observedAt)
    ) {
      excludedAvailability++;
      return [];
    }
    return [parsed.data];
  });
  // Filtering must precede revision conflict/deduplication at EACH historical decision.
  const historyAt = (cutoff: string) =>
    inspectComparablePriceHistory(
      input.series,
      observations.filter((p) => Date.parse(p.availableAt) <= Date.parse(cutoff)),
      cutoff,
    );
  const history = historyAt(asOf);
  const availabilityByPoint = new Map<string, string>();
  for (const observation of observations) {
    if (Date.parse(observation.availableAt) > Date.parse(asOf)) continue;
    const accepted = inspectComparablePriceHistory(input.series, [observation], asOf).points[0];
    if (!accepted) continue;
    const key = JSON.stringify(accepted),
      previous = availabilityByPoint.get(key);
    if (!previous || Date.parse(observation.availableAt) < Date.parse(previous))
      availabilityByPoint.set(key, observation.availableAt);
  }
  const policy = SEASONAL_CANDIDATE_POLICY;
  const end = monthOf(asOf),
    start = end - policy.trainingMonths - policy.holdoutMonths,
    holdout = start + policy.trainingMonths;
  const inWindow = (p: PriceObservation, from: number, to: number) =>
    monthOf(p.observedAt) >= from && monthOf(p.observedAt) < to;
  const observedMonths = new Set(
    history.points.filter((p) => inWindow(p, start, end)).map((p) => monthOf(p.observedAt)),
  );
  const missingMonths = Array.from({ length: 36 }, (_, i) => start + i)
    .filter((m) => !observedMonths.has(m))
    .map(label);
  const coverageWindows = Array.from({ length: 25 }, (_, i) => ({
    from: label(start + i),
    observed: Array.from({ length: 12 }, (_, n) => start + i + n).filter((m) =>
      observedMonths.has(m),
    ).length,
  }));
  const coveragePass = coverageWindows.every(
    (w) => w.observed >= policy.minimumObservedMonthsPerYear,
  );
  const trainingFor = (at: string, target: number, from: number, to: number) =>
    historyAt(at).points.filter(
      (p) => inWindow(p, from, to) && monthOf(p.observedAt) % 12 === target % 12,
    );

  function snapshotPrice(snapshot: SeasonalSnapshot, cutoff: string) {
    const request = snapshot.request,
      s = input.series;
    if (
      request.asOf !== cutoff ||
      !z.iso.datetime({ offset: true }).safeParse(snapshot.availableAt).success ||
      Date.parse(snapshot.availableAt) > Date.parse(cutoff) ||
      s.kind !== 'quote' ||
      request.organizationId !== s.organizationId ||
      request.productId !== s.productId ||
      request.variant !== s.variant ||
      request.condition !== s.condition ||
      request.destinationId !== s.destinationId ||
      request.baseUnit !== s.baseUnit ||
      request.requiredUnits !== s.requiredUnits ||
      request.currency !== s.currency ||
      request.exponent !== s.exponent
    )
      return null;
    const point = historyAt(cutoff).points.find((p) => p.id === snapshot.observationId);
    if (!point) return null;
    const comparison = compareDeliveredOffers(request, snapshot.offers);
    const row = comparison.rows.find((r) => r.offerId === comparison.bestOfferId && r.eligible);
    if (!row?.total) return null;
    const offer = snapshot.offers
      .map((o) => deliveredOfferSchema.safeParse(o))
      .find((o) => o.success && o.data.offerId === row.offerId);
    if (
      !offer?.success ||
      offer.data.sellerId !== s.sellerId ||
      offer.data.listingId !== s.listingId ||
      offer.data.source.evidenceId !== point.evidenceId ||
      Date.parse(offer.data.source.observedAt) !== Date.parse(point.observedAt) ||
      convertQuantity('1', offer.data.purchaseUnit, request.baseUnit, offer.data.conversion) !==
        s.packUnits ||
      row.total.amountMinor !== point.deliveredTotal!.amountMinor
    )
      return null;
    return { amount: amount(point), point, offer: offer.data };
  }
  function canWait(snapshot: SeasonalSnapshot, target: number) {
    const timing = verifiedPriceTiming(snapshot.request),
      at = Date.parse(monthStart(target));
    return (
      timing !== null &&
      hasVerifiedPurchaseNeed(snapshot.request) &&
      timing.orderBy > Date.parse(snapshot.request.asOf) &&
      at <= timing.orderBy &&
      at < timing.firstShortageAt
    );
  }
  const months: CandidateMonth[] = [];
  for (let target = holdout; target < end; target++) {
    const frames = input.decisions.filter((f) => monthOf(f.before.request.asOf) + 1 === target);
    const frame = frames.length === 1 ? frames[0] : undefined;
    const decisionAt =
      frame?.before.request.asOf ?? new Date(Date.parse(monthStart(target)) - 1).toISOString();
    const known = historyAt(decisionAt);
    const training = trainingFor(decisionAt, target, start, holdout);
    const actual = history.points.find((p) => monthOf(p.observedAt) === target);
    const baseline = known.points.at(-1);
    const predicted =
      training.length >= policy.minimumTrainingObservationsPerCalendarMonth
        ? medianTwice(training)
        : null;
    const row: CandidateMonth = {
      month: label(target),
      decisionAt,
      prediction:
        predicted === null ? null : { numeratorMinor: predicted.toString(), denominator: '2' },
      trainingEvidenceIds: training.map((p) => p.evidenceId),
      baselineEvidenceId: baseline?.evidenceId ?? null,
      actualEvidenceId: actual?.evidenceId ?? null,
      candidateErrorTwiceMinor: null,
      baselineErrorTwiceMinor: null,
      localAction: 'unavailable',
      reasons: [],
      buyNowMinor: null,
      candidateCostMinor: null,
    };
    months.push(row);
    if (predicted === null || !baseline || !actual) {
      row.reasons.push('insufficient_evidence');
      continue;
    }
    row.candidateErrorTwiceMinor = abs(predicted - 2n * amount(actual)).toString();
    row.baselineErrorTwiceMinor = (2n * abs(amount(baseline) - amount(actual))).toString();
    if (!frame) {
      row.reasons.push(
        frames.length > 1 ? 'duplicate_decision_month' : 'historical_snapshot_missing',
      );
      continue;
    }
    if (!hasVerifiedPurchaseNeed(frame.before.request)) {
      row.reasons.push('purchase_need_unverified');
      continue;
    }
    const before = snapshotPrice(frame.before, decisionAt);
    if (!before) {
      row.reasons.push('historical_quote_or_timing_unverified');
      continue;
    }
    row.buyNowMinor = before.amount.toString();
    row.localAction = 'buy_now';
    row.candidateCostMinor = row.buyNowMinor;
    if (!reductionQualifies(predicted, before.amount)) {
      row.reasons.push('reduction_below_provisional_threshold');
      continue;
    }
    if (!canWait(frame.before, target)) {
      row.reasons.push('safe_reorder_deadline_prevents_wait');
      continue;
    }
    const after = frame.after && snapshotPrice(frame.after, monthStart(target));
    const originalTiming = verifiedPriceTiming(frame.before.request)!;
    if (
      !after?.offer.arrival ||
      Date.parse(after.offer.arrival.latest) > originalTiming.firstShortageAt
    ) {
      row.localAction = 'unavailable';
      row.candidateCostMinor = null;
      row.reasons.push('wait_outcome_or_delivery_unverified');
      continue;
    }
    row.localAction = 'wait_candidate';
    row.candidateCostMinor = after.amount.toString();
    row.reasons.push('local_provisional_evaluation_only');
  }
  const paired = months.filter(
    (m) => m.candidateErrorTwiceMinor !== null && m.baselineErrorTwiceMinor !== null,
  );
  const candidateError = paired.reduce((n, m) => n + BigInt(m.candidateErrorTwiceMinor!), 0n);
  const baselineError = paired.reduce((n, m) => n + BigInt(m.baselineErrorTwiceMinor!), 0n);
  const unpricedMonths = months
    .filter((m) => m.buyNowMinor === null || m.candidateCostMinor === null)
    .map((m) => m.month);
  const costsComplete = unpricedMonths.length === 0;
  const waits = months.filter((m) => m.localAction === 'wait_candidate').length;
  const buyNow = months.reduce((n, m) => n + BigInt(m.buyNowMinor ?? '0'), 0n);
  const candidateCost = months.reduce((n, m) => n + BigInt(m.candidateCostMinor ?? '0'), 0n);
  const meetsProvisionalThresholds =
    coveragePass &&
    paired.length > 0 &&
    candidateError <= baselineError &&
    costsComplete &&
    waits >= policy.minimumHoldoutWaits &&
    buyNow > candidateCost;
  let current: {
    localAction: CandidateMonth['localAction'];
    reasons: string[];
    prediction: FractionalMinor | null;
    waitUntil: string | null;
    trainingEvidenceIds: string[];
  } | null = null;
  if (input.current) {
    const target = end + 1,
      training = trainingFor(asOf, target, end - policy.trainingMonths, end);
    const predicted =
      training.length >= policy.minimumTrainingObservationsPerCalendarMonth
        ? medianTwice(training)
        : null;
    const quote = snapshotPrice(input.current, asOf);
    current = {
      localAction: 'unavailable',
      reasons: [],
      prediction:
        predicted === null ? null : { numeratorMinor: predicted.toString(), denominator: '2' },
      waitUntil: null,
      trainingEvidenceIds: training.map((p) => p.evidenceId),
    };
    if (!meetsProvisionalThresholds || predicted === null)
      current.reasons.push('insufficient_evidence');
    else if (!hasVerifiedPurchaseNeed(input.current.request))
      current.reasons.push('purchase_need_unverified');
    else if (!quote) current.reasons.push('current_quote_or_timing_unverified');
    else if (!canWait(input.current, target) || !reductionQualifies(predicted, quote.amount)) {
      current.localAction = 'buy_now';
      current.reasons.push('no_safe_qualifying_wait');
    } else {
      current.localAction = 'wait_candidate';
      current.waitUntil = monthStart(target);
      current.reasons.push(
        'local_provisional_evaluation_only',
        'future_quote_and_delivery_require_revalidation',
      );
    }
  }
  return {
    policy: SEASONAL_CANDIDATE_POLICY,
    state:
      coveragePass && paired.length > 0 && costsComplete
        ? ('evaluated' as const)
        : ('insufficient_evidence' as const),
    customerAdvice: 'disabled' as const,
    automaticOrderingEligible: false as const,
    realPredictiveUsefulness: 'not_established' as const,
    asOf,
    history,
    excludedAvailability,
    availability: history.points.map((p) => ({
      id: p.id,
      availableAt: availabilityByPoint.get(JSON.stringify(p))!,
    })),
    split: {
      trainingFrom: label(start),
      trainingThrough: label(holdout - 1),
      holdoutFrom: label(holdout),
      through: label(end - 1),
    },
    coverage: { missingMonths, windows: coverageWindows, passesProvisionalThreshold: coveragePass },
    months,
    priceError: {
      pairedMonths: paired.length,
      candidate: paired.length
        ? { numeratorMinor: candidateError.toString(), denominator: String(2 * paired.length) }
        : null,
      lastObserved: paired.length
        ? { numeratorMinor: baselineError.toString(), denominator: String(2 * paired.length) }
        : null,
    },
    costs: {
      state: costsComplete ? ('evaluated' as const) : ('insufficient_evidence' as const),
      waits,
      decisionMonths: months.length,
      evaluatedMonths: months.length - unpricedMonths.length,
      unpricedMonths,
      buyNowMinor: costsComplete ? buyNow.toString() : null,
      candidateMinor: costsComplete ? candidateCost.toString() : null,
      savingsMinor: costsComplete ? (buyNow - candidateCost).toString() : null,
    },
    meetsProvisionalThresholds,
    current,
  };
}
