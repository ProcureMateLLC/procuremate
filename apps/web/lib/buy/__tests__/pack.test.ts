import { describe, expect, it } from 'vitest';
import { landedPackPrice, normalizePackSize, packNoun, packsForUnits } from '../pack';

describe('normalizePackSize', () => {
  it('treats missing, zero and nonsense pack sizes as a single unit', () => {
    // vendor_prices.pack_size defaults to 1 and older rows predate it being
    // populated, so "no pack" has to be the safe reading, never "free".
    for (const bad of [null, undefined, 0, -4, Number.NaN, 0.5]) {
      expect(normalizePackSize(bad)).toBe(1);
    }
  });

  it('truncates a fractional pack size rather than inventing a part-pack', () => {
    expect(normalizePackSize(21.9)).toBe(21);
  });

  it('keeps a real pack size', () => {
    expect(normalizePackSize(21)).toBe(21);
  });
});

describe('landedPackPrice', () => {
  it('is what one pack actually costs — the number the store charges', () => {
    // The Amoxicillin case: $0.63/capsule x 21 capsules = the $13.23 bottle.
    expect(landedPackPrice(0.63, 21)).toBeCloseTo(13.23, 2);
  });

  it('equals the unit price when the item is not sold in packs', () => {
    expect(landedPackPrice(4.98, 1)).toBeCloseTo(4.98, 2);
  });

  it('normalizes a bad pack size instead of returning 0 or NaN', () => {
    expect(landedPackPrice(4.98, 0)).toBeCloseTo(4.98, 2);
    expect(landedPackPrice(4.98, null)).toBeCloseTo(4.98, 2);
  });
});

describe('packsForUnits', () => {
  it('rounds UP — you cannot buy most of a pack', () => {
    // Short 40 capsules, sold 21 to a bottle: two bottles, not 1.9.
    expect(packsForUnits(40, 21)).toBe(2);
    expect(packsForUnits(22, 21)).toBe(2);
    expect(packsForUnits(21, 21)).toBe(1);
  });

  it('never returns zero, so adding to the cart always adds something', () => {
    expect(packsForUnits(0, 21)).toBe(1);
    expect(packsForUnits(-5, 21)).toBe(1);
  });

  it('is a straight count when there is no pack', () => {
    expect(packsForUnits(7, 1)).toBe(7);
  });

  it('normalizes a bad pack size rather than dividing by zero', () => {
    expect(packsForUnits(7, 0)).toBe(7);
    expect(packsForUnits(7, null)).toBe(7);
  });
});

describe('packNoun', () => {
  it('counts packs when the item comes in packs', () => {
    expect(packNoun(1, 35)).toBe('pack');
    expect(packNoun(2, 35)).toBe('packs');
  });

  it('counts units when the item is sold singly', () => {
    expect(packNoun(1, 1)).toBe('unit');
    expect(packNoun(3, 1)).toBe('units');
  });

  it('reads a missing or nonsense pack size as sold singly, like normalizePackSize', () => {
    expect(packNoun(1, null)).toBe('unit');
    expect(packNoun(2, 0)).toBe('units');
  });
});
