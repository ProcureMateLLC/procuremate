import { describe, expect, it } from 'vitest';
import { meetsSavingsThreshold, recSavingsPct } from '../savings-filter';

describe('recSavingsPct', () => {
  it('computes per-unit savings percentage vs the current price', () => {
    expect(recSavingsPct({ current_unit_price: 10, suggested_unit_price: 9 })).toBeCloseTo(10);
    expect(recSavingsPct({ current_unit_price: 20, suggested_unit_price: 15 })).toBeCloseTo(25);
  });

  it('returns null when the current price is unknown or zero', () => {
    expect(recSavingsPct({ current_unit_price: null, suggested_unit_price: 9 })).toBeNull();
    expect(recSavingsPct({ current_unit_price: 0, suggested_unit_price: 9 })).toBeNull();
  });

  it('can be negative when the suggestion costs more', () => {
    expect(recSavingsPct({ current_unit_price: 10, suggested_unit_price: 12 })).toBeCloseTo(-20);
  });
});

describe('meetsSavingsThreshold', () => {
  const rec = { current_unit_price: 10, suggested_unit_price: 9 }; // 10% savings

  it('keeps everything when the threshold is off (≤ 0)', () => {
    expect(meetsSavingsThreshold({ current_unit_price: 10, suggested_unit_price: 9.99 }, 0)).toBe(
      true,
    );
  });

  it('keeps recs meeting or exceeding the threshold', () => {
    expect(meetsSavingsThreshold(rec, 5)).toBe(true);
    expect(meetsSavingsThreshold(rec, 10)).toBe(true);
  });

  it('suppresses recs below the threshold', () => {
    expect(meetsSavingsThreshold(rec, 11)).toBe(false);
  });

  it('keeps recs whose current price is unknown (cannot compute a percentage)', () => {
    expect(meetsSavingsThreshold({ current_unit_price: null, suggested_unit_price: 9 }, 50)).toBe(
      true,
    );
  });
});
