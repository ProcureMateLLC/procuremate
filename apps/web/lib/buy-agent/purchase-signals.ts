/**
 * Purchase-timing signals (PM-261) — pure, no I/O, no clock.
 *
 * Reads the descriptive stats computePriceMetrics already produces (plus the
 * raw price series and consumption events) and turns them into actionable
 * timing signals: unusual price movement, sustained climbs, clearly good
 * prices, demand spikes, and repeated seasonal patterns. Each signal carries
 * the trigger that fired, a plain-language action, its supporting evidence,
 * an honest confidence tier, and a monthly dollar impact when a burn rate
 * makes one computable.
 *
 * The core product principle here is "do not pretend certainty": every rule
 * has a minimum-data gate below which it stays silent, thin histories are
 * labeled low confidence with the sample size in the evidence, and
 * repeated calendar patterns remain descriptive and low confidence: this legacy
 * history has no exact-series lineage or chronological holdout. Seasonal buying
 * activation belongs to P34's accepted policy, not these heuristics.
 */
import type { QuantityChange } from './burn-rate';
import type { PricePoint } from './price-context';
import type { PriceMetrics } from './price-metrics';

const DAY_MS = 86_400_000;

/** Current price this far above the historical median reads as a spike. */
const SPIKE_OVER_MEDIAN_PCT = 0.15;
/** pctFromBaseline at or below this reads as a clearly good price. */
const GOOD_PRICE_PCT = -0.1;
/** Both the 30- and 60-day trends must rise at least this much. */
const SUSTAINED_RISE_PCT = 0.05;
/** Recent-vs-baseline usage ratio that reads as a demand spike. */
const USAGE_SPIKE_RATIO = 1.5;
const USAGE_RECENT_DAYS = 14;
const USAGE_BASELINE_DAYS = 45;
/** Fewer consumption events than this cannot diagnose a spike. */
const USAGE_MIN_EVENTS = 5;
/** Price observations below this never produce a price signal. */
const PRICE_MIN_SAMPLES = 3;
const CONFIDENCE_HIGH_SAMPLES = 8;
/** A same-month average this far above the year's reads as seasonal. */
const SEASONAL_OVER_YEAR_PCT = 0.1;

export type SignalConfidence = 'low' | 'medium' | 'high';

export type PurchaseSignalKind =
  'price_spike' | 'sustained_price_rise' | 'good_price' | 'usage_spike' | 'seasonal_pattern';

export interface PurchaseSignal {
  kind: PurchaseSignalKind;
  /** The condition that fired, in plain language. */
  trigger: string;
  /** What to do about it, in plain language. */
  action: string;
  /** Supporting facts, each one sentence. */
  evidence: string[];
  confidence: SignalConfidence;
  /** |current − median| × burn × 30 days, when a burn rate exists. */
  estMonthlyImpactUsd: number | null;
}

export interface PurchaseSignalsInput {
  metrics: PriceMetrics;
  /** The full price series behind `metrics` (used for vendor corroboration + seasonality). */
  points: PricePoint[];
  /** Consumption events (negative deltas), most useful over ~60 days. */
  usage: QuantityChange[];
  unitsPerDay: number | null;
  coverageDays: number | null;
  now: Date;
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;
const usd = (n: number): string => `$${n.toFixed(2)}`;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Distinct non-empty sources among points within `days` of now. */
function recentSources(points: PricePoint[], now: Date, days: number): Set<string> {
  const since = now.getTime() - days * DAY_MS;
  return new Set(
    points
      .filter(
        (p) =>
          new Date(p.observedAt).getTime() >= since &&
          new Date(p.observedAt).getTime() <= now.getTime() &&
          p.source,
      )
      .map((p) => p.source!),
  );
}

function priceConfidence(metrics: PriceMetrics, corroborated: boolean): SignalConfidence {
  if (corroborated && metrics.sampleSize >= PRICE_MIN_SAMPLES) return 'high';
  if (metrics.sampleSize >= CONFIDENCE_HIGH_SAMPLES) return 'medium';
  return 'low';
}

function sampleEvidence(metrics: PriceMetrics): string {
  return `${metrics.sampleSize} price observation${metrics.sampleSize === 1 ? '' : 's'} on file`;
}

function monthlyImpact(
  current: number | null,
  reference: number | null,
  unitsPerDay: number | null,
): number | null {
  if (current == null || reference == null || unitsPerDay == null || unitsPerDay <= 0) return null;
  return round2(Math.abs(current - reference) * unitsPerDay * 30);
}

export function detectPurchaseSignals(input: PurchaseSignalsInput): PurchaseSignal[] {
  const { metrics, points, usage, unitsPerDay, now } = input;
  const signals: PurchaseSignal[] = [];

  const enoughPrices = metrics.sampleSize >= PRICE_MIN_SAMPLES;
  // Two distinct vendors quoting inside the last two weeks corroborate the
  // current level — a single vendor's move could be that vendor, not the market.
  const corroborated = recentSources(points, now, 14).size >= 2;

  // --- price spike -------------------------------------------------------
  const spiked =
    enoughPrices &&
    metrics.current != null &&
    metrics.median != null &&
    metrics.median > 0 &&
    metrics.current >= metrics.median * (1 + SPIKE_OVER_MEDIAN_PCT);
  if (spiked) {
    const over = (metrics.current! - metrics.median!) / metrics.median!;
    signals.push({
      kind: 'price_spike',
      trigger: `Current price is ${pct(over)} above the trailing median of ${usd(metrics.median!)}.`,
      action:
        'Prices are unusually high — compare verified delivered prices and check the Restock order-by date before buying.',
      evidence: [
        `Current ${usd(metrics.current!)} vs median ${usd(metrics.median!)} (${pct(over)} above).`,
        sampleEvidence(metrics),
        ...(corroborated ? ['More than one vendor shows the same elevated level.'] : []),
      ],
      confidence: priceConfidence(metrics, corroborated),
      estMonthlyImpactUsd: monthlyImpact(metrics.current, metrics.median, unitsPerDay),
    });
  }

  // --- sustained rise ----------------------------------------------------
  if (
    enoughPrices &&
    metrics.trend30?.direction === 'rising' &&
    metrics.trend60?.direction === 'rising' &&
    metrics.trend30.changePct >= SUSTAINED_RISE_PCT &&
    metrics.trend60.changePct >= SUSTAINED_RISE_PCT
  ) {
    signals.push({
      kind: 'sustained_price_rise',
      trigger: `Price has climbed steadily: ${pct(metrics.trend60.changePct)} over 60 days, still rising over the last 30.`,
      action: 'If this item is on the buy list anyway, buy sooner rather than later.',
      evidence: [
        `30-day trend ${pct(metrics.trend30.changePct)}, 60-day trend ${pct(metrics.trend60.changePct)}.`,
        sampleEvidence(metrics),
      ],
      confidence: priceConfidence(metrics, corroborated),
      estMonthlyImpactUsd: null,
    });
  }

  // --- clearly good price (mutually exclusive with a spike by construction:
  // a current price can't sit both 15% above the median and 10% under the
  // baseline unless the history is degenerate, and the spike check runs first)
  if (
    enoughPrices &&
    !spiked &&
    metrics.pctFromBaseline != null &&
    metrics.pctFromBaseline <= GOOD_PRICE_PCT
  ) {
    signals.push({
      kind: 'good_price',
      trigger: `Current price is ${pct(-metrics.pctFromBaseline)} below the 90-day baseline.`,
      action: 'Good time to buy this item; consider covering the next month now.',
      evidence: [
        `Current ${metrics.current != null ? usd(metrics.current) : 'price'} vs the trailing baseline (${pct(-metrics.pctFromBaseline)} under).`,
        sampleEvidence(metrics),
      ],
      confidence: priceConfidence(metrics, corroborated),
      estMonthlyImpactUsd: monthlyImpact(metrics.current, metrics.average, unitsPerDay),
    });
  }

  // --- usage spike ---------------------------------------------------------
  const usageSignal = detectUsageSpike(usage, now);
  if (usageSignal) signals.push(usageSignal);

  // --- seasonality ---------------------------------------------------------
  const seasonal = detectSeasonalPattern(points, now);
  if (seasonal) signals.push(seasonal);

  return signals;
}

function detectUsageSpike(usage: QuantityChange[], now: Date): PurchaseSignal | null {
  const events = usage.filter(
    (u) =>
      u.quantityDelta < 0 &&
      Number.isFinite(u.createdAt.getTime()) &&
      u.createdAt.getTime() <= now.getTime(),
  );
  if (events.length < USAGE_MIN_EVENTS) return null;
  const nowMs = now.getTime();
  const recentSince = nowMs - USAGE_RECENT_DAYS * DAY_MS;
  const baselineSince = recentSince - USAGE_BASELINE_DAYS * DAY_MS;

  let recentUnits = 0;
  let baselineUnits = 0;
  for (const e of events) {
    const at = e.createdAt.getTime();
    if (at >= recentSince) recentUnits += -e.quantityDelta;
    else if (at >= baselineSince) baselineUnits += -e.quantityDelta;
  }
  if (baselineUnits <= 0) return null; // no baseline to compare against

  const recentRate = recentUnits / USAGE_RECENT_DAYS;
  const baselineRate = baselineUnits / USAGE_BASELINE_DAYS;
  if (baselineRate <= 0 || recentRate < baselineRate * USAGE_SPIKE_RATIO) return null;

  const ratio = recentRate / baselineRate;
  return {
    kind: 'usage_spike',
    trigger: `Usage over the last ${USAGE_RECENT_DAYS} days is running ${ratio.toFixed(1)}x the prior ${USAGE_BASELINE_DAYS}-day rate.`,
    action:
      'Demand is rising faster than normal — consider a temporary par increase and check coverage before it bites.',
    evidence: [
      `${round2(recentRate)} units/day recently vs ${round2(baselineRate)} units/day before.`,
      `${events.length} consumption events observed.`,
    ],
    confidence: events.length >= 20 ? 'medium' : 'low',
    estMonthlyImpactUsd: null,
  };
}

/**
 * A month whose average price sat ≥10% above its own year's average, in at
 * least two different years, is a seasonal pattern worth a note. One year of
 * data can never fire this — a single elevated month proves nothing about
 * seasons (per the issue: never pretend certainty).
 */
function detectSeasonalPattern(points: PricePoint[], now: Date): PurchaseSignal | null {
  const usable = points.filter(
    (p) =>
      Number.isFinite(p.unitLandedCost) &&
      p.unitLandedCost > 0 &&
      Number.isFinite(Date.parse(p.observedAt)) &&
      Date.parse(p.observedAt) <= now.getTime(),
  );
  if (usable.length === 0) return null;

  // Bucket by (year, month); compute each year's average and flag month-years
  // sitting ≥ threshold above their year.
  const byYear = new Map<number, Map<number, number[]>>();
  for (const p of usable) {
    const d = new Date(p.observedAt);
    const months = byYear.get(d.getUTCFullYear()) ?? new Map<number, number[]>();
    const arr = months.get(d.getUTCMonth()) ?? [];
    arr.push(p.unitLandedCost);
    months.set(d.getUTCMonth(), arr);
    byYear.set(d.getUTCFullYear(), months);
  }

  const elevatedByMonth = new Map<number, number>(); // month -> years elevated
  for (const months of byYear.values()) {
    const all = [...months.values()].flat();
    if (all.length < 6 || months.size < 6) continue; // a sparse year proves nothing
    const yearAvg = all.reduce((s, v) => s + v, 0) / all.length;
    if (yearAvg <= 0) continue;
    for (const [month, values] of months) {
      const monthAvg = values.reduce((s, v) => s + v, 0) / values.length;
      if (monthAvg >= yearAvg * (1 + SEASONAL_OVER_YEAR_PCT)) {
        elevatedByMonth.set(month, (elevatedByMonth.get(month) ?? 0) + 1);
      }
    }
  }

  const repeated = [...elevatedByMonth.entries()].filter(([, years]) => years >= 2);
  if (repeated.length === 0) return null;
  // Report the strongest upcoming/nearest month for a single, clear note.
  const monthNames = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const currentMonth = now.getUTCMonth();
  const [month, years] = repeated.sort(
    (a, b) => ((a[0] - currentMonth + 12) % 12) - ((b[0] - currentMonth + 12) % 12),
  )[0]!;

  return {
    kind: 'seasonal_pattern',
    trigger: `${monthNames[month]} prices ran at least ${pct(SEASONAL_OVER_YEAR_PCT)} above the yearly average in ${years} different years.`,
    action:
      'Review comparable delivered prices. Seasonal buying advice is unavailable for this unverified historical series.',
    evidence: [
      `Historical observation pattern across ${years} calendar years.`,
      'Exact product, pack, seller, location, currency, terms and chronological holdout are not verified; this is not a forecast.',
    ],
    confidence: 'low',
    estMonthlyImpactUsd: null,
  };
}
