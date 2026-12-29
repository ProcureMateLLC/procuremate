/**
 * How fresh a room's last count is (sub-project C, PM-410). Pure: takes the
 * room's most recent `scan_commits` row (when + what it found) and the clock,
 * and returns a tier plus the plain-language line a person reads on the room.
 *
 * The tier colours nothing and gates nothing — a recount is a convenience, not
 * the mechanism that keeps the system honest. It only decides which rooms the
 * handheld suggests counting next.
 */

export type CountFreshnessTier = 'fresh' | 'aging' | 'stale' | 'never';

/** What the latest count found: how many of its lines actually changed. */
export interface CountDrift {
  /** Lines whose counted quantity differed (the receipt's `applied.length`). */
  differed: number;
  /** Every line the count covered, changed or not (`scan_commits.line_count`). */
  lines: number;
}

export interface CountFreshness {
  tier: CountFreshnessTier;
  /** "Counted 3 days ago", "Not counted in 6 weeks", "Never counted". */
  label: string;
  /** "Last count matched" / "Last count found 3 differences"; null when never counted. */
  sublabel: string | null;
  lastCountedAt: string | null;
  lastCountDrift: CountDrift | null;
}

export interface CountFreshnessInput {
  lastCountedAt: string | null;
  lastCountDrift: CountDrift | null;
  /** The clock, as ISO — passed in so the derivation is deterministic. */
  now: string;
}

const DAY_MS = 86_400_000;
/** Up to this many whole days a count is fresh. */
const FRESH_MAX_DAYS = 7;
/** Up to this many whole days a count is aging; beyond it, stale. */
const AGING_MAX_DAYS = 30;
/** From this many days the label speaks in weeks rather than days. */
const WEEKS_FROM_DAYS = 14;
/** From this many days a stale label speaks in months rather than weeks. */
const MONTHS_FROM_DAYS = 90;

/** Whole days between the count and now; a count in the future reads as today. */
function wholeDaysSince(lastCountedAt: string, now: string): number {
  const elapsed = Date.parse(now) - Date.parse(lastCountedAt);
  return Math.max(0, Math.floor(elapsed / DAY_MS));
}

function tierFor(days: number): Exclude<CountFreshnessTier, 'never'> {
  if (days <= FRESH_MAX_DAYS) return 'fresh';
  if (days <= AGING_MAX_DAYS) return 'aging';
  return 'stale';
}

function countedLabel(days: number): string {
  if (days === 0) return 'Counted today';
  if (days === 1) return 'Counted yesterday';
  if (days < WEEKS_FROM_DAYS) return `Counted ${days} days ago`;
  return `Counted ${Math.floor(days / 7)} weeks ago`;
}

function notCountedLabel(days: number): string {
  if (days < MONTHS_FROM_DAYS) return `Not counted in ${Math.floor(days / 7)} weeks`;
  return `Not counted in ${Math.floor(days / 30)} months`;
}

function driftSublabel(drift: CountDrift | null): string | null {
  if (drift === null) return null;
  if (drift.differed === 0) return 'Last count matched';
  if (drift.differed === 1) return 'Last count found 1 difference';
  return `Last count found ${drift.differed} differences`;
}

export function deriveCountFreshness(input: CountFreshnessInput): CountFreshness {
  const { lastCountedAt, lastCountDrift } = input;
  if (lastCountedAt === null) {
    return {
      tier: 'never',
      label: 'Never counted',
      sublabel: null,
      lastCountedAt: null,
      lastCountDrift: null,
    };
  }
  const days = wholeDaysSince(lastCountedAt, input.now);
  const tier = tierFor(days);
  return {
    tier,
    label: tier === 'stale' ? notCountedLabel(days) : countedLabel(days),
    sublabel: driftSublabel(lastCountDrift),
    lastCountedAt,
    lastCountDrift,
  };
}
