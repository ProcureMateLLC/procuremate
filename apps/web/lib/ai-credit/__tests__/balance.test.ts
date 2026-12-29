import { describe, it, expect } from 'vitest';
import {
  buildCreditState,
  DEFAULT_INCLUDED_MICROS,
  formatMicros,
  utcMonthStartIso,
} from '../balance';

const base = {
  includedMicros: DEFAULT_INCLUDED_MICROS,
  includedUsedMicros: 0,
  purchasedGrantedMicros: 0,
  purchasedSpentMicros: 0,
};

describe('DEFAULT_INCLUDED_MICROS', () => {
  it('is exactly $10.00 in micro-dollars', () => {
    expect(DEFAULT_INCLUDED_MICROS).toBe(10_000_000);
  });
});

describe('buildCreditState', () => {
  it('reports a fresh org as fully stocked and unblocked', () => {
    const s = buildCreditState(base);
    expect(s.includedRemainingMicros).toBe(10_000_000);
    expect(s.availableMicros).toBe(10_000_000);
    expect(s.pctUsed).toBe(0);
    expect(s.blocked).toBe(false);
  });

  it('draws down the included allowance first', () => {
    const s = buildCreditState({ ...base, includedUsedMicros: 2_500_000 });
    expect(s.includedRemainingMicros).toBe(7_500_000);
    expect(s.availableMicros).toBe(7_500_000);
    expect(s.pctUsed).toBe(25);
    expect(s.blocked).toBe(false);
  });

  it('blocks when the included allowance is exactly spent and nothing was bought', () => {
    const s = buildCreditState({ ...base, includedUsedMicros: 10_000_000 });
    expect(s.includedRemainingMicros).toBe(0);
    expect(s.availableMicros).toBe(0);
    expect(s.pctUsed).toBe(100);
    expect(s.blocked).toBe(true);
  });

  it('never reports negative remaining after an overshooting final call', () => {
    // The gate gets to check "is anything left", not "will this call fit", so
    // the last call of the month can push spend past the allowance.
    const s = buildCreditState({ ...base, includedUsedMicros: 10_400_000 });
    expect(s.includedRemainingMicros).toBe(0);
    expect(s.availableMicros).toBe(0);
    expect(s.pctUsed).toBe(100);
    expect(s.blocked).toBe(true);
  });

  it('keeps the org running on purchased credit once the allowance is gone', () => {
    const s = buildCreditState({
      ...base,
      includedUsedMicros: 10_000_000,
      purchasedGrantedMicros: 25_000_000,
      purchasedSpentMicros: 4_000_000,
    });
    expect(s.includedRemainingMicros).toBe(0);
    expect(s.purchasedRemainingMicros).toBe(21_000_000);
    expect(s.availableMicros).toBe(21_000_000);
    expect(s.blocked).toBe(false);
  });

  it('blocks only when both buckets are empty', () => {
    const s = buildCreditState({
      ...base,
      includedUsedMicros: 10_000_000,
      purchasedGrantedMicros: 25_000_000,
      purchasedSpentMicros: 25_000_000,
    });
    expect(s.availableMicros).toBe(0);
    expect(s.blocked).toBe(true);
  });

  it('carries purchased credit across a month reset', () => {
    // New month: includedUsed resets to 0, purchased balance does not.
    const s = buildCreditState({
      ...base,
      includedUsedMicros: 0,
      purchasedGrantedMicros: 25_000_000,
      purchasedSpentMicros: 20_000_000,
    });
    expect(s.includedRemainingMicros).toBe(10_000_000);
    expect(s.purchasedRemainingMicros).toBe(5_000_000);
    expect(s.availableMicros).toBe(15_000_000);
  });

  it('handles an org whose allowance was set to zero', () => {
    const s = buildCreditState({ ...base, includedMicros: 0 });
    expect(s.pctUsed).toBe(100);
    expect(s.blocked).toBe(true);
  });

  it('treats NULL sums from an empty ledger as zero', () => {
    const s = buildCreditState({
      includedMicros: DEFAULT_INCLUDED_MICROS,
      includedUsedMicros: null,
      purchasedGrantedMicros: null,
      purchasedSpentMicros: null,
    });
    expect(s.availableMicros).toBe(10_000_000);
    expect(s.blocked).toBe(false);
  });
});

describe('formatMicros', () => {
  it('renders whole and fractional dollars', () => {
    expect(formatMicros(10_000_000)).toBe('$10.00');
    expect(formatMicros(3_400_000)).toBe('$3.40');
    expect(formatMicros(0)).toBe('$0.00');
  });

  it('rounds sub-cent amounts to the nearest cent for display', () => {
    expect(formatMicros(4_999)).toBe('$0.00');
    expect(formatMicros(5_001)).toBe('$0.01');
  });

  it('never renders a negative amount', () => {
    expect(formatMicros(-500_000)).toBe('$0.00');
  });
});

describe('utcMonthStartIso', () => {
  it('returns the first instant of the UTC month', () => {
    expect(utcMonthStartIso(new Date('2026-08-01T00:00:00.000Z'))).toBe('2026-08-01T00:00:00.000Z');
    expect(utcMonthStartIso(new Date('2026-08-31T23:59:59.999Z'))).toBe('2026-08-01T00:00:00.000Z');
  });

  it('agrees for two callers in different local zones on the same instant', () => {
    // Defect #6: the sidebar used local midnight and settings used UTC, so the
    // same org saw two different numbers on the first/last day of a month.
    //
    // These instants are written with NON-UTC offsets on purpose. The previous
    // version of this test only passed UTC instants, so a regression to
    // getFullYear()/getMonth() would still pass on a UTC CI box — which is
    // exactly the bug it is named for.
    // 2026-09-01T09:00+05:30 is 03:30Z — already September everywhere.
    expect(utcMonthStartIso(new Date('2026-09-01T09:00:00+05:30'))).toBe(
      '2026-09-01T00:00:00.000Z',
    );
    // 2026-08-31T20:00-08:00 is 2026-09-01T04:00Z: still AUGUST locally, but
    // September in UTC. Local-time arithmetic would answer 2026-08-01 here.
    expect(utcMonthStartIso(new Date('2026-08-31T20:00:00-08:00'))).toBe(
      '2026-09-01T00:00:00.000Z',
    );
    // Mirror case: 2026-09-01T01:00+05:30 is 2026-08-31T19:30Z — September
    // locally, August in UTC.
    expect(utcMonthStartIso(new Date('2026-09-01T01:00:00+05:30'))).toBe(
      '2026-08-01T00:00:00.000Z',
    );
  });
});
