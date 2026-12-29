/**
 * Pure credit arithmetic for the AI meter.
 *
 * Every number here is DERIVED from the append-only ledger — there is no stored
 * balance column anywhere in the schema. (`ai_call_log.credits` is a dead
 * column despite its name; it has never been written.) A stored balance can drift from the
 * ledger, and every drift is money. The trade-off is that each read costs a few
 * aggregate queries; the payoff is that the balance is incapable of being wrong.
 */

/** $10.00, the allowance included with the $250 base plan. Never charged
 *  separately and never presented to the user as a charge. */
export const DEFAULT_INCLUDED_MICROS = 10_000_000;

export interface CreditStateInput {
  /** The org's monthly allowance. */
  includedMicros: number;
  /** Spend THIS UTC month funded by the included allowance. */
  includedUsedMicros: number | null;
  /** All-time sum of purchased credit packs. */
  purchasedGrantedMicros: number | null;
  /** All-time spend funded by purchased credit. */
  purchasedSpentMicros: number | null;
}

export interface CreditState {
  includedMicros: number;
  includedUsedMicros: number;
  includedRemainingMicros: number;
  purchasedRemainingMicros: number;
  /** What the org can still spend right now, across both buckets. */
  availableMicros: number;
  /** Percent of the monthly allowance consumed, 0-100, for the meter bar. */
  pctUsed: number;
  /** True when AI must be refused. */
  blocked: boolean;
}

function nonNegative(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

export function buildCreditState(input: CreditStateInput): CreditState {
  const includedMicros = nonNegative(input.includedMicros);
  const includedUsedMicros = nonNegative(input.includedUsedMicros);
  const purchasedGranted = nonNegative(input.purchasedGrantedMicros);
  const purchasedSpent = nonNegative(input.purchasedSpentMicros);

  // Clamped at zero: the gate checks "is anything left", not "will this call
  // fit" (cost is unknowable until the call returns), so the last call of a
  // month can overshoot. Remaining must never read as negative.
  const includedRemainingMicros = Math.max(0, includedMicros - includedUsedMicros);
  const purchasedRemainingMicros = Math.max(0, purchasedGranted - purchasedSpent);
  const availableMicros = includedRemainingMicros + purchasedRemainingMicros;

  const pctUsed =
    includedMicros <= 0
      ? 100
      : Math.min(100, Math.max(0, Math.round((includedUsedMicros / includedMicros) * 100)));

  return {
    includedMicros,
    includedUsedMicros,
    includedRemainingMicros,
    purchasedRemainingMicros,
    availableMicros,
    pctUsed,
    blocked: availableMicros <= 0,
  };
}

/** Display only. Rounds to the nearest cent and never shows a negative. */
export function formatMicros(micros: number): string {
  const safe = Number.isFinite(micros) && micros > 0 ? micros : 0;
  return `$${(Math.round(safe / 10_000) / 100).toFixed(2)}`;
}

/**
 * First instant of the current UTC month.
 *
 * UTC, not local. The sidebar used local midnight while settings used UTC, so
 * the same org saw two different spend figures on the first and last day of
 * every month. One function, used by every caller, makes that impossible.
 */
export function utcMonthStartIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}
