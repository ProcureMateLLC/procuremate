/**
 * How fresh a store price is (PM-540). Pure: takes when the price was found,
 * what happened on the last check of that store, and the clock, and returns the
 * one line every surface shows beside a price — web item page, Compare stores,
 * the phone.
 *
 * Two rules it exists to hold: a failed check never looks fresh, and an old
 * price shows its date. Nothing here ever says "live".
 */

export type PriceCheckFailure = 'not_found' | 'error' | 'credit_exhausted';

const FAILURES: ReadonlySet<string> = new Set<PriceCheckFailure>([
  'not_found',
  'error',
  'credit_exhausted',
]);

export function isPriceCheckFailure(value: unknown): value is PriceCheckFailure {
  return typeof value === 'string' && FAILURES.has(value);
}

export type PriceFreshnessTier = 'fresh' | 'old' | 'failed' | 'none';

export interface PriceFreshnessInput {
  /** `vendor_prices.quoted_at` of the current price; null when there is none. */
  quotedAt: string | null;
  /** When this store was last checked for this product; null when never. */
  lastAttemptAt: string | null;
  lastFailureReason: PriceCheckFailure | null;
  /** The clock, as ISO — passed in so the derivation is deterministic. */
  now: string;
}

export interface PriceFreshness {
  tier: PriceFreshnessTier;
  /** "Checked 3 days ago", "Price from Sep 3", "Last attempt failed · price is 4 days old". */
  label: string;
  /** Why the last check failed, in a sentence; null unless it failed. */
  detail: string | null;
  failureReason: PriceCheckFailure | null;
  ageDays: number | null;
}

const DAY_MS = 86_400_000;
/** Up to this many whole days a price reads as checked recently. */
const FRESH_MAX_DAYS = 14;

const FAILURE_DETAIL: Record<PriceCheckFailure, string> = {
  not_found: "The store didn't show a price for this product.",
  // No rerun promise: the store may no longer be watched, and a watched one's
  // schedule line already says when checks run.
  error: "The check didn't finish.",
  credit_exhausted: 'Skipped because your AI credit ran out.',
};

/** Whole days between the price and now; a price in the future reads as today. */
function wholeDaysSince(iso: string, now: string): number {
  return Math.max(0, Math.floor((Date.parse(now) - Date.parse(iso)) / DAY_MS));
}

/** "Sep 3", or "Sep 3, 2025" when the price is from another year. */
function formatPriceDate(iso: string, now: string): string {
  const sameYear = new Date(iso).getUTCFullYear() === new Date(now).getUTCFullYear();
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  });
}

function checkedLabel(days: number): string {
  if (days === 0) return 'Checked today';
  if (days === 1) return 'Checked yesterday';
  return `Checked ${days} days ago`;
}

function keptPriceLabel(quotedAt: string | null, days: number | null, now: string): string {
  if (quotedAt === null || days === null) return 'no price yet';
  if (days === 0) return 'price is from today';
  if (days === 1) return 'price is 1 day old';
  if (days <= FRESH_MAX_DAYS) return `price is ${days} days old`;
  return `price from ${formatPriceDate(quotedAt, now)}`;
}

/** A check that failed after the current price was found is the state of that price. */
function currentFailure(input: PriceFreshnessInput): PriceCheckFailure | null {
  const { quotedAt, lastAttemptAt, lastFailureReason } = input;
  if (lastFailureReason === null || lastAttemptAt === null) return null;
  if (quotedAt !== null && Date.parse(lastAttemptAt) <= Date.parse(quotedAt)) return null;
  return lastFailureReason;
}

export function derivePriceFreshness(input: PriceFreshnessInput): PriceFreshness {
  const { quotedAt, now } = input;
  const ageDays = quotedAt === null ? null : wholeDaysSince(quotedAt, now);
  const failure = currentFailure(input);
  if (failure !== null) {
    return {
      tier: 'failed',
      label: `Last attempt failed · ${keptPriceLabel(quotedAt, ageDays, now)}`,
      detail: FAILURE_DETAIL[failure],
      failureReason: failure,
      ageDays,
    };
  }
  if (quotedAt === null || ageDays === null) {
    return {
      tier: 'none',
      label: 'No price yet',
      detail: null,
      failureReason: null,
      ageDays: null,
    };
  }
  if (ageDays <= FRESH_MAX_DAYS) {
    return {
      tier: 'fresh',
      label: checkedLabel(ageDays),
      detail: null,
      failureReason: null,
      ageDays,
    };
  }
  return {
    tier: 'old',
    label: `Price from ${formatPriceDate(quotedAt, now)}`,
    detail: null,
    failureReason: null,
    ageDays,
  };
}

/**
 * The date of a price, for surfaces that do not know how the last check of that
 * store went (Compare stores' saved quotes, the phone's price summary). It says
 * when the price is from and never claims a check, so a failed check elsewhere
 * cannot make it look fresh.
 */
export function describePriceDate(quotedAt: string, now: string): string {
  const days = wholeDaysSince(quotedAt, now);
  if (days === 0) return 'Price from today';
  if (days === 1) return 'Price from yesterday';
  if (days <= FRESH_MAX_DAYS) return `Price from ${days} days ago`;
  return `Price from ${formatPriceDate(quotedAt, now)}`;
}
