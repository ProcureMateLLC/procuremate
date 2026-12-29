/**
 * Price-history metrics — pure, no I/O, no clock (spec: PM-260 metrics slice).
 *
 * Descriptive stats over the trailing price series ProcureMate already stores in
 * vendor_prices (read as PricePoint[] via the price_history_for_item RPC). Every
 * number is deterministically derived — no model in the loop. Percent-from-baseline
 * reuses computePriceContext so the codebase keeps ONE baseline definition.
 */
import {
  computePriceContext,
  DEFAULT_PRICE_CONTEXT_CONFIG,
  type PricePoint,
} from './price-context';

const DAY_MS = 86_400_000;
/** |changePct| below this reads as 'flat' (avoids calling noise a trend). */
const FLAT_THRESHOLD_PCT = 0.02;
/** Landed-cost moves smaller than this are rounding noise, not a real change. */
const CHANGE_EPSILON = 0.0001;

export interface PriceTrend {
  windowDays: number;
  direction: 'rising' | 'falling' | 'flat';
  /** Signed % change across the window; positive = rising toward now. */
  changePct: number;
  /** Observations inside the window. */
  sampleSize: number;
}

interface PriceChange {
  fromPrice: number;
  toPrice: number;
  changePct: number;
  /** ISO timestamp of the newer (to) observation. */
  at: string;
}

export interface PriceMetrics {
  sampleSize: number;
  current: number | null;
  currentObservedAt: string | null;
  low: number | null;
  high: number | null;
  average: number | null;
  median: number | null;
  trend30: PriceTrend | null;
  trend60: PriceTrend | null;
  trend90: PriceTrend | null;
  volatility: number | null;
  lastChange: PriceChange | null;
  pctFromBaseline: number | null;
}

const round = (n: number, dp = 4): number => {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
};

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

const msOf = (iso: string): number => new Date(iso).getTime();

const EMPTY: PriceMetrics = {
  sampleSize: 0,
  current: null,
  currentObservedAt: null,
  low: null,
  high: null,
  average: null,
  median: null,
  trend30: null,
  trend60: null,
  trend90: null,
  volatility: null,
  lastChange: null,
  pctFromBaseline: null,
};

export function computePriceMetrics(points: PricePoint[], now: Date): PriceMetrics {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return EMPTY;
  // Usable observations only, newest first.
  const usable = points
    .filter(
      (p) =>
        Number.isFinite(p.unitLandedCost) &&
        p.unitLandedCost > 0 &&
        Number.isFinite(msOf(p.observedAt)) &&
        msOf(p.observedAt) <= nowMs,
    )
    .sort((a, b) => msOf(b.observedAt) - msOf(a.observedAt));
  if (usable.length === 0) return EMPTY;

  const costs = usable.map((p) => p.unitLandedCost);
  const current = usable[0]!.unitLandedCost;

  const mean = costs.reduce((s, c) => s + c, 0) / costs.length;
  const variance = costs.reduce((s, c) => s + (c - mean) ** 2, 0) / costs.length; // population
  const stddev = Math.sqrt(variance);

  const trendFor = (windowDays: number): PriceTrend | null => {
    const since = nowMs - windowDays * DAY_MS;
    const inWin = usable.filter((p) => msOf(p.observedAt) >= since);
    if (inWin.length < 2) return null;
    // Least-squares slope of landedCost over daysAgo. Newer points have a smaller
    // daysAgo, so a price rising toward now yields a negative slope; the change
    // across the window (old -> new) is therefore -slope * windowDays.
    const xs = inWin.map((p) => (nowMs - msOf(p.observedAt)) / DAY_MS);
    const ys = inWin.map((p) => p.unitLandedCost);
    const n = inWin.length;
    const mx = xs.reduce((s, v) => s + v, 0) / n;
    const my = ys.reduce((s, v) => s + v, 0) / n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (xs[i]! - mx) * (ys[i]! - my);
      den += (xs[i]! - mx) ** 2;
    }
    const slopePerDay = den === 0 ? 0 : num / den;
    const changePct = my > 0 ? round((-slopePerDay * windowDays) / my) : 0;
    const direction =
      changePct > FLAT_THRESHOLD_PCT
        ? 'rising'
        : changePct < -FLAT_THRESHOLD_PCT
          ? 'falling'
          : 'flat';
    return { windowDays, direction, changePct, sampleSize: n };
  };

  // Most recent real move: walk newest -> oldest, first adjacent pair that differs.
  let lastChange: PriceChange | null = null;
  for (let i = 0; i < usable.length - 1; i++) {
    const to = usable[i]!;
    const from = usable[i + 1]!;
    if (Math.abs(to.unitLandedCost - from.unitLandedCost) > CHANGE_EPSILON) {
      lastChange = {
        fromPrice: round(from.unitLandedCost),
        toPrice: round(to.unitLandedCost),
        changePct:
          from.unitLandedCost > 0
            ? round((to.unitLandedCost - from.unitLandedCost) / from.unitLandedCost)
            : 0,
        at: to.observedAt,
      };
      break;
    }
  }

  // pctFromBaseline: reuse the existing 90-day volume-weighted baseline. Its
  // delta_pct IS (current - baseline) / baseline, so there is one baseline in the
  // codebase, never two that can drift.
  const since90 = nowMs - 90 * DAY_MS;
  const window90 = usable.filter((p) => msOf(p.observedAt) >= since90);
  const ctx = computePriceContext(
    { history: window90, currentLanded: current, otherLiveOffers: [] },
    DEFAULT_PRICE_CONTEXT_CONFIG,
  );

  return {
    sampleSize: usable.length,
    current: round(current),
    currentObservedAt: usable[0]!.observedAt,
    low: round(Math.min(...costs)),
    high: round(Math.max(...costs)),
    average: round(mean),
    median: round(median(costs)!),
    trend30: trendFor(30),
    trend60: trendFor(60),
    trend90: trendFor(90),
    volatility: costs.length >= 2 && mean > 0 ? round(stddev / mean) : null,
    lastChange,
    pctFromBaseline: ctx?.delta_pct ?? null,
  };
}

/**
 * Where the current price sits against the usual one, in words: "12.5% below
 * usual", "3% above usual", "at the usual price". `pct` is `pctFromBaseline`;
 * null says nothing. One sentence for the item page's pill and the phone's
 * price summary, so the two cannot word the same number differently.
 */
export function describeVsUsual(pct: number | null): string | null {
  if (pct === null) return null;
  const amount = `${(Math.abs(pct) * 100).toFixed(1).replace(/\.0$/, '')}%`;
  if (pct < 0) return `${amount} below usual`;
  if (pct > 0) return `${amount} above usual`;
  return 'at the usual price';
}
