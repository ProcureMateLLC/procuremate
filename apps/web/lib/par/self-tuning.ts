/**
 * Self-tuning par (Location System v2 §4.3). The cold-start par from the benchmark
 * formula removes the blank page; real usage makes it right. As scans, counts, and
 * orders accumulate, we compute the observed daily burn and converge the par from
 * the benchmark toward the observed rate — weighting real data more heavily as the
 * sample grows. Mate PROPOSES the adjustment (never silent), carrying a confidence
 * state reusing the existing high/medium/low pattern.
 *
 * Pure + dependency-free for direct unit testing.
 */
import { roundUpToPack } from './par-engine';

export type Confidence = 'high' | 'medium' | 'low';

export interface TuneInputs {
  /** Current (benchmark or last-accepted) par for this item-in-room. */
  benchmarkPar: number;
  /** Observed consumption per day from the ledger (transfers excluded — §3.2). */
  observedDailyBurn: number;
  /** Days of supply target (same one the benchmark used). */
  daysOfSupply: number;
  /** Safety buffer fraction (same one the benchmark used). */
  buffer: number;
  /** Pack/case size to round the proposal to. */
  packSize: number;
  /** Number of observation-days behind observedDailyBurn (the sample size). */
  sampleDays: number;
}

export interface TuneProposal {
  /** The par we'd converge to (benchmark blended with observed, rounded to pack). */
  suggestedPar: number;
  /** 0..1 weight given to observed data (grows with sample size). */
  observedWeight: number;
  confidence: Confidence;
  /** True when the suggestion differs from the benchmark enough to surface to the user. */
  shouldPropose: boolean;
}

// Smoothing constant: at sampleDays = SMOOTHING the observed rate gets 50% weight.
const SMOOTHING = 14;

export function confidenceFor(sampleDays: number): Confidence {
  if (sampleDays >= 30) return 'high';
  if (sampleDays >= 10) return 'medium';
  return 'low';
}

/**
 * Blend the benchmark par with an observed par (derived the same way the benchmark
 * was: burn × days × buffer), weighting observed by sampleDays/(sampleDays+K). Mate
 * surfaces the result only when it moves the par by a meaningful margin.
 */
export function proposeTunedPar(input: TuneInputs): TuneProposal {
  const sample = Math.max(0, input.sampleDays);
  const observedWeight = sample / (sample + SMOOTHING);

  const observedParRaw =
    Math.max(0, input.observedDailyBurn) *
    Math.max(0, input.daysOfSupply) *
    (1 + Math.max(0, input.buffer));

  const blended = (1 - observedWeight) * input.benchmarkPar + observedWeight * observedParRaw;
  const suggestedPar = roundUpToPack(blended, input.packSize);

  // Only worth proposing when it shifts the par by > ~10% (and at least one pack),
  // and we have a non-trivial sample — otherwise the noise isn't worth a nudge.
  const delta = Math.abs(suggestedPar - input.benchmarkPar);
  const meaningful =
    sample >= 7 && delta > 0 && delta >= Math.max(input.packSize, input.benchmarkPar * 0.1);

  return {
    suggestedPar,
    observedWeight,
    confidence: confidenceFor(sample),
    shouldPropose: meaningful,
  };
}
