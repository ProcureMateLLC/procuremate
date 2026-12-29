import { describe, expect, it } from 'vitest';
import { clampNumber } from '../invoice-extraction';

describe('clampNumber', () => {
  it('returns the fallback when the env value is undefined', () => {
    expect(clampNumber(undefined, 0.02, 0, 1)).toBe(0.02);
  });

  it('returns the fallback for a non-numeric value (would parse to NaN)', () => {
    expect(clampNumber('not-a-number', 0.02, 0, 1)).toBe(0.02);
    expect(clampNumber('', 0.02, 0, 1)).toBe(0.02);
  });

  it('parses a valid in-range value', () => {
    expect(clampNumber('0.05', 0.02, 0, 1)).toBe(0.05);
    expect(clampNumber('2', 1, 0, 3)).toBe(2);
  });

  it('clamps a value above the max down to the max', () => {
    expect(clampNumber('5', 1, 0, 3)).toBe(3);
    expect(clampNumber('1.5', 0.02, 0, 1)).toBe(1);
  });

  it('clamps a negative value up to the min', () => {
    expect(clampNumber('-1', 1, 0, 3)).toBe(0);
    expect(clampNumber('-0.5', 0.02, 0, 1)).toBe(0);
  });
});
