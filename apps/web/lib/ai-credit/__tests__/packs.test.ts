import { describe, it, expect } from 'vitest';
import { CREDIT_PACKS_MICROS, isCreditPack, packAmountCents } from '../packs';

describe('isCreditPack', () => {
  it('accepts every offered pack', () => {
    for (const p of CREDIT_PACKS_MICROS) expect(isCreditPack(p)).toBe(true);
  });

  it('rejects an amount the client made up', () => {
    // The amount drives a real charge. Anything not on the allowlist is refused
    // rather than passed through to Stripe.
    expect(isCreditPack(1)).toBe(false);
    expect(isCreditPack(9_999_999)).toBe(false);
    expect(isCreditPack(1_000_000_000)).toBe(false);
    expect(isCreditPack(-10_000_000)).toBe(false);
  });

  it('rejects non-numeric junk', () => {
    expect(isCreditPack('10000000')).toBe(false);
    expect(isCreditPack(null)).toBe(false);
    expect(isCreditPack(undefined)).toBe(false);
    expect(isCreditPack(NaN)).toBe(false);
    expect(isCreditPack({})).toBe(false);
  });
});

describe('packAmountCents', () => {
  it('converts each pack to whole cents with no rounding', () => {
    expect(packAmountCents(10_000_000)).toBe(1_000);
    expect(packAmountCents(25_000_000)).toBe(2_500);
    expect(packAmountCents(50_000_000)).toBe(5_000);
  });

  it('yields an exact integer for every pack', () => {
    // Rounding must never decide what a customer is charged.
    for (const p of CREDIT_PACKS_MICROS) {
      const cents = packAmountCents(p);
      expect(Number.isInteger(cents)).toBe(true);
      expect(cents * 10_000).toBe(p);
    }
  });
});
