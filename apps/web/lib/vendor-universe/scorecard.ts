/**
 * Vendor reliability scorecard (PM-262) — pure, no I/O, no clock.
 *
 * Turns completed order lifecycles (purchase→receive, per vendor) into a
 * confidence-gated reliability summary: fill-rate, on-time %, cycle time,
 * short/over counts. On-time uses the vendor's promised default_lead_days as the
 * yardstick (there is no stored promised delivery date). All metrics degrade to
 * null when there is no order history — the common state until orders flow through.
 */
const DAY_MS = 86_400_000;
const CONFIDENCE_MEDIUM_MIN = 3;
const CONFIDENCE_HIGH_MIN = 8;

export type ReconcileStatus = 'pending' | 'match' | 'short' | 'over';
type ScorecardConfidence = 'none' | 'low' | 'medium' | 'high';

export interface VendorOrderObservation {
  purchasedAt: string;
  receivedAt: string;
  expectedQty: number;
  receivedQty: number;
  reconcileStatus: ReconcileStatus;
  leadDays: number;
}

export interface VendorScorecard {
  orders: number;
  fillRate: number | null;
  onTimePct: number | null;
  avgCycleDays: number | null;
  shortCount: number;
  overCount: number;
  matchCount: number;
  confidence: ScorecardConfidence;
}

export const EMPTY_VENDOR_SCORECARD: VendorScorecard = {
  orders: 0,
  fillRate: null,
  onTimePct: null,
  avgCycleDays: null,
  shortCount: 0,
  overCount: 0,
  matchCount: 0,
  confidence: 'none',
};

const round = (n: number, dp: number): number => {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
};

export function computeVendorScorecard(obs: VendorOrderObservation[]): VendorScorecard {
  const usable = obs.filter(
    (o) =>
      o.expectedQty > 0 &&
      Number.isFinite(new Date(o.purchasedAt).getTime()) &&
      Number.isFinite(new Date(o.receivedAt).getTime()),
  );
  const orders = usable.length;
  if (orders === 0) return EMPTY_VENDOR_SCORECARD;

  let fillSum = 0;
  let onTime = 0;
  let cycleSum = 0;
  let shortCount = 0;
  let overCount = 0;
  let matchCount = 0;
  for (const o of usable) {
    fillSum += o.receivedQty / o.expectedQty;
    const p = new Date(o.purchasedAt).getTime();
    const r = new Date(o.receivedAt).getTime();
    if (r <= p + o.leadDays * DAY_MS) onTime += 1;
    cycleSum += (r - p) / DAY_MS;
    if (o.reconcileStatus === 'short') shortCount += 1;
    else if (o.reconcileStatus === 'over') overCount += 1;
    else if (o.reconcileStatus === 'match') matchCount += 1;
  }

  const confidence: ScorecardConfidence =
    orders >= CONFIDENCE_HIGH_MIN ? 'high' : orders >= CONFIDENCE_MEDIUM_MIN ? 'medium' : 'low';

  return {
    orders,
    fillRate: round(fillSum / orders, 2),
    onTimePct: round(onTime / orders, 2),
    avgCycleDays: round(cycleSum / orders, 1),
    shortCount,
    overCount,
    matchCount,
    confidence,
  };
}
