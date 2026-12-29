import { describe, expect, it } from 'vitest';
import {
  derivePriceFreshness,
  describePriceDate,
  isPriceCheckFailure,
  type PriceFreshnessInput,
} from '../price-freshness';

const NOW = '2026-09-23T15:00:00.000Z';

function daysAgo(days: number): string {
  return new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
}

function fresh(overrides: Partial<PriceFreshnessInput>) {
  return derivePriceFreshness({
    quotedAt: null,
    lastAttemptAt: null,
    lastFailureReason: null,
    now: NOW,
    ...overrides,
  });
}

describe('derivePriceFreshness', () => {
  it('says so when there is no price', () => {
    expect(fresh({})).toEqual({
      tier: 'none',
      label: 'No price yet',
      detail: null,
      failureReason: null,
      ageDays: null,
    });
  });

  it.each([
    [0, 'Checked today'],
    [1, 'Checked yesterday'],
    [4, 'Checked 4 days ago'],
    [14, 'Checked 14 days ago'],
  ])('a price %i days old is fresh: %s', (days, label) => {
    expect(fresh({ quotedAt: daysAgo(days) })).toMatchObject({
      tier: 'fresh',
      label,
      ageDays: days,
    });
  });

  it('a future timestamp reads as today', () => {
    expect(fresh({ quotedAt: '2026-09-24T09:00:00.000Z' })).toMatchObject({
      tier: 'fresh',
      label: 'Checked today',
      ageDays: 0,
    });
  });

  it('an old price shows its date, with the year only when it is not this year', () => {
    expect(fresh({ quotedAt: '2026-09-03T12:00:00.000Z' })).toMatchObject({
      tier: 'old',
      label: 'Price from Sep 3',
      ageDays: 20,
    });
    expect(fresh({ quotedAt: '2025-11-30T12:00:00.000Z' }).label).toBe('Price from Nov 30, 2025');
  });

  it('a failed check never looks fresh, and says how old the price it kept is', () => {
    const failed = fresh({
      quotedAt: daysAgo(4),
      lastAttemptAt: daysAgo(0),
      lastFailureReason: 'not_found',
    });
    expect(failed).toEqual({
      tier: 'failed',
      label: 'Last attempt failed · price is 4 days old',
      detail: "The store didn't show a price for this product.",
      failureReason: 'not_found',
      ageDays: 4,
    });
  });

  it.each([
    [0, 'Last attempt failed · price is from today'],
    [1, 'Last attempt failed · price is 1 day old'],
    [30, 'Last attempt failed · price from Aug 24'],
  ])('failure label for a %i-day-old price', (days, label) => {
    // The price was found an hour before the check that failed.
    const quotedAt = new Date(Date.parse(daysAgo(days)) - 3_600_000).toISOString();
    expect(fresh({ quotedAt, lastAttemptAt: NOW, lastFailureReason: 'error' }).label).toBe(label);
  });

  it('a failed first check has no price to show', () => {
    expect(
      fresh({ lastAttemptAt: daysAgo(1), lastFailureReason: 'credit_exhausted' }),
    ).toMatchObject({
      tier: 'failed',
      label: 'Last attempt failed · no price yet',
      detail: 'Skipped because your AI credit ran out.',
    });
  });

  it('explains an unfinished check without promising a rerun (the store may no longer be watched)', () => {
    expect(
      fresh({ quotedAt: daysAgo(2), lastAttemptAt: NOW, lastFailureReason: 'error' }).detail,
    ).toBe("The check didn't finish.");
  });

  it('a failure older than the current price is history, not the state of the price', () => {
    expect(
      fresh({ quotedAt: daysAgo(1), lastAttemptAt: daysAgo(3), lastFailureReason: 'not_found' }),
    ).toMatchObject({ tier: 'fresh', label: 'Checked yesterday', failureReason: null });
  });

  it('a failure reason without an attempt time is ignored', () => {
    expect(fresh({ quotedAt: daysAgo(2), lastFailureReason: 'error' }).tier).toBe('fresh');
  });

  it('never calls a price live', () => {
    for (const days of [0, 3, 40, 400]) {
      expect(fresh({ quotedAt: daysAgo(days) }).label.toLowerCase()).not.toContain('live');
    }
  });
});

describe('describePriceDate', () => {
  // For surfaces that know when a price was found but not how the last check
  // went: they date the price and never claim it was "checked".
  it.each([
    [0, 'Price from today'],
    [1, 'Price from yesterday'],
    [6, 'Price from 6 days ago'],
    [14, 'Price from 14 days ago'],
  ])('%i days old: %s', (days, label) => {
    expect(describePriceDate(daysAgo(days), NOW)).toBe(label);
  });

  it('names the date once the price is older than two weeks', () => {
    expect(describePriceDate('2026-09-03T12:00:00.000Z', NOW)).toBe('Price from Sep 3');
    expect(describePriceDate('2025-11-30T12:00:00.000Z', NOW)).toBe('Price from Nov 30, 2025');
  });
});

describe('isPriceCheckFailure', () => {
  it('accepts only the recorded failure reasons', () => {
    expect(isPriceCheckFailure('not_found')).toBe(true);
    expect(isPriceCheckFailure('error')).toBe(true);
    expect(isPriceCheckFailure('credit_exhausted')).toBe(true);
    expect(isPriceCheckFailure('bogus')).toBe(false);
    expect(isPriceCheckFailure(null)).toBe(false);
  });
});
