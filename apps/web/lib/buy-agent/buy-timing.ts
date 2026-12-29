/**
 * Buy-timing assessment (PM-264) — pure, no I/O, no clock.
 *
 * Fuses the price-context (is it cheap vs the 90-day baseline?) with inventory
 * coverage (days of stock left) into a clear buy/consider/wait signal, plus a
 * confidence tier and honest missing-data notes. Necessity overrides price:
 * critically low coverage buys even at a bad price. Mate turns this into prose.
 */
import type { PriceContext } from '@procuremate/shared-types';

/** Below this many days of coverage, buy regardless of price. */
const COVERAGE_CRITICAL_DAYS = 7;
const CONFIDENCE_HIGH_SAMPLES = 8;
const CONFIDENCE_MIN_SAMPLES = 3;

export type BuyTimingSignal = 'buy_now' | 'consider' | 'wait' | 'insufficient_data';
export type BuyTimingConfidence = 'low' | 'medium' | 'high';

export interface BuyTimingInput {
  priceContext: PriceContext | null;
  quantityOnHand: number;
  unitsPerDay: number | null;
  burnDataPoints: number;
}

export interface BuyTimingAssessment {
  signal: BuyTimingSignal;
  confidence: BuyTimingConfidence;
  coverageDays: number | null;
  missingData: string[];
}

export function assessBuyTiming(input: BuyTimingInput): BuyTimingAssessment {
  const { priceContext, quantityOnHand, unitsPerDay, burnDataPoints } = input;

  const coverageDays =
    unitsPerDay != null && unitsPerDay > 0 ? Math.round(quantityOnHand / unitsPerDay) : null;

  const missingData: string[] = [];
  if (priceContext == null) {
    missingData.push('not enough price history to compare against a baseline');
  } else if (priceContext.sample_size < CONFIDENCE_MIN_SAMPLES) {
    missingData.push(
      `only ${priceContext.sample_size} recent price observation${
        priceContext.sample_size === 1 ? '' : 's'
      }`,
    );
  } else if (priceContext.baseline_source === 'invoice_fallback') {
    missingData.push('the baseline comes from a single invoice, not a full price history');
  }
  if (unitsPerDay == null) {
    missingData.push('no recent usage history, so days of coverage is unknown');
  }

  let signal: BuyTimingSignal;
  if (priceContext == null) {
    signal = 'insufficient_data';
  } else if (coverageDays != null && coverageDays <= COVERAGE_CRITICAL_DAYS) {
    signal = 'buy_now';
  } else if (priceContext.label === 'GOOD') {
    signal = 'buy_now';
  } else if (priceContext.label === 'BAD') {
    signal = 'wait';
  } else {
    signal = 'consider';
  }

  let confidence: BuyTimingConfidence;
  if (
    priceContext == null ||
    priceContext.sample_size < CONFIDENCE_MIN_SAMPLES ||
    priceContext.baseline_source === 'invoice_fallback'
  ) {
    confidence = 'low';
  } else if (
    priceContext.sample_size >= CONFIDENCE_HIGH_SAMPLES &&
    priceContext.baseline_source === 'history' &&
    burnDataPoints >= CONFIDENCE_MIN_SAMPLES
  ) {
    confidence = 'high';
  } else {
    confidence = 'medium';
  }

  return { signal, confidence, coverageDays, missingData };
}

export interface BuyTimingCopy {
  /** One plain-English line answering "should I buy now?". */
  headline: string;
  /** One supporting sentence with the numbers behind the call. */
  detail: string;
}

const pct = (deltaPct: number): string => `${Math.round(Math.abs(deltaPct) * 100)}%`;

/**
 * Deterministic plain-English copy for a buy-timing assessment (PM-263 UI slice).
 * Chat lets Claude phrase the same assessment as prose; UI surfaces render this
 * fixed copy so two screens can never disagree about what the signal means.
 */
export function describeBuyTiming(
  assessment: BuyTimingAssessment,
  priceContext: PriceContext | null,
): BuyTimingCopy {
  const { signal, coverageDays } = assessment;

  if (signal === 'insufficient_data' || priceContext == null) {
    return {
      headline: 'Not enough price history yet',
      detail:
        'Buy when you need it — Argus learns what this item usually costs as quotes and invoices come in.',
    };
  }

  const delta = priceContext.delta_pct;
  const coverage =
    coverageDays != null ? `You have about ${coverageDays} days of stock left.` : null;

  // Mirrors the engine's rule order: critically low coverage is the buy_now
  // trigger before price, so it gets the need-driven copy.
  if (signal === 'buy_now' && coverageDays != null && coverageDays <= COVERAGE_CRITICAL_DAYS) {
    const price =
      priceContext.label === 'GOOD'
        ? `The price is also ${pct(delta)} below its usual level.`
        : priceContext.label === 'BAD'
          ? `The price is ${pct(delta)} above usual, but you'll run out first.`
          : 'The price is at its normal level.';
    return {
      headline: `Buy now — about ${coverageDays} days of stock left`,
      detail: price,
    };
  }

  if (signal === 'buy_now') {
    return {
      headline: `Good time to stock up — ${pct(delta)} below the usual price`,
      detail: coverage
        ? `${coverage} Buying extra now locks in the low price.`
        : 'Buying extra now locks in the low price.',
    };
  }

  if (signal === 'wait') {
    return {
      headline: 'Price is running high — wait if you can',
      detail: coverage
        ? `It's ${pct(delta)} above the usual level, and ${coverage.charAt(0).toLowerCase()}${coverage.slice(1, -1)} — there's room to wait.`
        : `It's ${pct(delta)} above the usual level.`,
    };
  }

  return {
    headline: 'Price is normal — buy when you need it',
    detail: coverage ?? 'No rush from the price side.',
  };
}
