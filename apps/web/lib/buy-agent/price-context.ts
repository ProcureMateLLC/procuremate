/**
 * Verdict layer — price-context calculator (spec 04 §4.1).
 *
 * Pure math, NO tokens and NO I/O. Computes a GOOD/FAIR/BAD price label from the
 * trailing-90-day landed-cost baseline plus the live cross-vendor spread. Every
 * number on the resulting pill must be independently verifiable (01 trust
 * principle), so this function only ever divides, averages, and compares — it
 * never asks a model anything.
 *
 * The baseline reads from vendor_prices history (the existing price cache — spec
 * §2 forbids a parallel price_history table); landed UNIT cost is
 * unit_price + shipping/pack_size, surfaced by the price_history_for_item RPC.
 */
import type { PriceContext } from '@procuremate/shared-types';

/** One trailing-window price observation for an item. */
export interface PricePoint {
  /** Per-unit landed cost (unit_price + shipping/pack_size). */
  unitLandedCost: number;
  /** Units in the pack — used as the volume weight for the baseline average. */
  packSize: number;
  /** Free-text source; an 'invoice'-tagged row is treated as ground truth. */
  source: string | null;
  observedAt: string;
}

export interface PriceContextInput {
  /** Trailing-window price points (any order). */
  history: PricePoint[];
  /** Best current landed unit cost among live vendor offers. */
  currentLanded: number | null;
  /** Landed unit costs of the OTHER live offers (excludes currentLanded). */
  otherLiveOffers: number[];
}

export interface PriceContextConfig {
  /** GOOD if delta_pct <= -goodThreshold. Default 0.08. */
  goodThreshold: number;
  /** BAD if delta_pct >= badThreshold. Default 0.08. */
  badThreshold: number;
  /** Below this many history points, fall back to invoice ground truth. */
  minSamples: number;
}

export const DEFAULT_PRICE_CONTEXT_CONFIG: PriceContextConfig = {
  goodThreshold: 0.08,
  badThreshold: 0.08,
  minSamples: 3,
};

const round = (n: number, dp: number): number => {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
};

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

const isInvoiceSource = (source: string | null): boolean =>
  typeof source === 'string' && /invoice/i.test(source);

/** Volume-weighted (by pack size) average landed unit cost. Falls back to a flat
 *  mean when all weights are non-positive. */
function volumeWeightedAverage(points: PricePoint[]): number | null {
  if (points.length === 0) return null;
  let weightedSum = 0;
  let weightTotal = 0;
  for (const p of points) {
    const w = p.packSize > 0 ? p.packSize : 1;
    weightedSum += p.unitLandedCost * w;
    weightTotal += w;
  }
  if (weightTotal <= 0) return null;
  return weightedSum / weightTotal;
}

/**
 * Build the price context for one recommendation, or null when there is not
 * enough signal to show a pill (no current price, or no baseline at all).
 *
 * - baseline: 90-day volume-weighted average when sample_size >= minSamples;
 *   otherwise the latest invoice ground-truth price (baseline_source =
 *   'invoice_fallback'). If neither exists, returns null.
 * - label: GOOD when delta_pct <= -goodThreshold, BAD when >= badThreshold,
 *   else FAIR.
 */
export function computePriceContext(
  input: PriceContextInput,
  config: PriceContextConfig = DEFAULT_PRICE_CONTEXT_CONFIG,
): PriceContext | null {
  const { currentLanded } = input;
  if (currentLanded == null || !Number.isFinite(currentLanded) || currentLanded <= 0) {
    return null;
  }

  const usableHistory = input.history.filter(
    (p) => Number.isFinite(p.unitLandedCost) && p.unitLandedCost > 0,
  );

  let baseline: number | null = null;
  let baselineSource: PriceContext['baseline_source'] = 'history';
  let sampleSize = 0;

  if (usableHistory.length >= config.minSamples) {
    baseline = volumeWeightedAverage(usableHistory);
    baselineSource = 'history';
    sampleSize = usableHistory.length;
  } else {
    // Fall back to the latest invoice ground-truth price; if no invoice row, use
    // the single most recent observation as the closest ground truth.
    const sorted = [...usableHistory].sort(
      (a, b) => new Date(b.observedAt).getTime() - new Date(a.observedAt).getTime(),
    );
    const invoice = sorted.find((p) => isInvoiceSource(p.source)) ?? sorted[0] ?? null;
    if (invoice) {
      baseline = invoice.unitLandedCost;
      baselineSource = 'invoice_fallback';
      sampleSize = 1;
    }
  }

  if (baseline == null || baseline <= 0) return null;

  // Round before comparing so the label always matches the percentage the card
  // shows (avoids -0.0799999… reading as FAIR at an exact -8% boundary).
  const deltaPct = round((currentLanded - baseline) / baseline, 4);

  let label: PriceContext['label'];
  if (deltaPct <= -config.goodThreshold) label = 'GOOD';
  else if (deltaPct >= config.badThreshold) label = 'BAD';
  else label = 'FAIR';

  const peerMedian = median(input.otherLiveOffers.filter((v) => Number.isFinite(v) && v > 0));
  const vendorSpreadPct =
    peerMedian != null && peerMedian > 0
      ? round((currentLanded - peerMedian) / peerMedian, 4)
      : null;

  return {
    label,
    current_landed: round(currentLanded, 4),
    baseline_landed: round(baseline, 4),
    delta_pct: round(deltaPct, 4),
    vendor_spread_pct: vendorSpreadPct,
    sample_size: sampleSize,
    baseline_source: baselineSource,
  };
}
