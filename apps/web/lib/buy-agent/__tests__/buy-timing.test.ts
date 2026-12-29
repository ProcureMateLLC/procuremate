import { describe, expect, it } from 'vitest';
import { assessBuyTiming, describeBuyTiming, type BuyTimingInput } from '../buy-timing';
import type { PriceContext } from '@procuremate/shared-types';

const ctx = (over: Partial<PriceContext>): PriceContext => ({
  label: 'FAIR',
  current_landed: 10,
  baseline_landed: 10,
  delta_pct: 0,
  vendor_spread_pct: null,
  sample_size: 10,
  baseline_source: 'history',
  ...over,
});

describe('assessBuyTiming', () => {
  it('buys now on a GOOD price with healthy coverage', () => {
    const r = assessBuyTiming({
      priceContext: ctx({ label: 'GOOD', delta_pct: -0.14 }),
      quantityOnHand: 120,
      unitsPerDay: 4,
      burnDataPoints: 6,
    });
    expect(r.signal).toBe('buy_now');
    expect(r.coverageDays).toBe(30);
    expect(r.confidence).toBe('high');
  });

  it('waits on a BAD price with healthy coverage', () => {
    const r = assessBuyTiming({
      priceContext: ctx({ label: 'BAD', delta_pct: 0.2 }),
      quantityOnHand: 120,
      unitsPerDay: 4,
      burnDataPoints: 6,
    });
    expect(r.signal).toBe('wait');
  });

  it('says consider on a FAIR price', () => {
    const r = assessBuyTiming({
      priceContext: ctx({ label: 'FAIR' }),
      quantityOnHand: 120,
      unitsPerDay: 4,
      burnDataPoints: 6,
    });
    expect(r.signal).toBe('consider');
  });

  it('lets critically low coverage override even a BAD price', () => {
    const r = assessBuyTiming({
      priceContext: ctx({ label: 'BAD', delta_pct: 0.2 }),
      quantityOnHand: 8,
      unitsPerDay: 4, // 2 days of coverage
      burnDataPoints: 6,
    });
    expect(r.coverageDays).toBe(2);
    expect(r.signal).toBe('buy_now');
  });

  it('returns insufficient_data + low confidence when there is no price context', () => {
    const r = assessBuyTiming({
      priceContext: null,
      quantityOnHand: 100,
      unitsPerDay: 4,
      burnDataPoints: 6,
    });
    expect(r.signal).toBe('insufficient_data');
    expect(r.confidence).toBe('low');
    expect(r.missingData.some((m) => /price history/i.test(m))).toBe(true);
  });

  it('is low confidence with too few price observations', () => {
    const r = assessBuyTiming({
      priceContext: ctx({ sample_size: 2 }),
      quantityOnHand: 100,
      unitsPerDay: 4,
      burnDataPoints: 6,
    });
    expect(r.confidence).toBe('low');
    expect(r.missingData.some((m) => m.includes('only 2'))).toBe(true);
  });

  it('is low confidence on an invoice-fallback baseline', () => {
    const r = assessBuyTiming({
      priceContext: ctx({ sample_size: 5, baseline_source: 'invoice_fallback' }),
      quantityOnHand: 100,
      unitsPerDay: 4,
      burnDataPoints: 6,
    });
    expect(r.confidence).toBe('low');
    expect(r.missingData.some((m) => /single invoice/i.test(m))).toBe(true);
  });

  it('is medium confidence with a moderate history sample', () => {
    const r = assessBuyTiming({
      priceContext: ctx({ sample_size: 5, baseline_source: 'history' }),
      quantityOnHand: 100,
      unitsPerDay: 4,
      burnDataPoints: 6,
    });
    expect(r.confidence).toBe('medium');
  });

  it('has null coverage and a missing-data note when there is no burn rate', () => {
    const r = assessBuyTiming({
      priceContext: ctx({ label: 'GOOD', delta_pct: -0.1 }),
      quantityOnHand: 100,
      unitsPerDay: null,
      burnDataPoints: 1,
    });
    expect(r.coverageDays).toBeNull();
    expect(r.signal).toBe('buy_now'); // GOOD price still buys
    expect(r.missingData.some((m) => /usage history/i.test(m))).toBe(true);
  });
});

describe('describeBuyTiming', () => {
  const assess = (over: Partial<BuyTimingInput>) =>
    assessBuyTiming({
      priceContext: ctx({}),
      quantityOnHand: 120,
      unitsPerDay: 4,
      burnDataPoints: 6,
      ...over,
    });

  it('explains a need-driven buy_now with the days of stock left', () => {
    const pc = ctx({ label: 'BAD', delta_pct: 0.2 });
    const input = { priceContext: pc, quantityOnHand: 8, unitsPerDay: 4, burnDataPoints: 6 };
    const d = describeBuyTiming(assess(input), pc);
    expect(d.headline).toMatch(/buy now/i);
    expect(d.headline).toMatch(/2 days/);
    expect(d.detail).toMatch(/20% above/);
  });

  it('explains a price-driven buy_now as a stock-up on the below-usual price', () => {
    const pc = ctx({ label: 'GOOD', delta_pct: -0.14 });
    const input = { priceContext: pc, quantityOnHand: 120, unitsPerDay: 4, burnDataPoints: 6 };
    const d = describeBuyTiming(assess(input), pc);
    expect(d.headline).toMatch(/stock up/i);
    expect(d.headline).toMatch(/14% below/);
  });

  it('explains wait with the above-usual delta and remaining coverage', () => {
    const pc = ctx({ label: 'BAD', delta_pct: 0.2 });
    const input = { priceContext: pc, quantityOnHand: 120, unitsPerDay: 4, burnDataPoints: 6 };
    const d = describeBuyTiming(assess(input), pc);
    expect(d.headline).toMatch(/wait/i);
    expect(d.detail).toMatch(/20% above/);
    expect(d.detail).toMatch(/30 days/);
  });

  it('explains consider as a normal price', () => {
    const pc = ctx({ label: 'FAIR' });
    const d = describeBuyTiming(assess({ priceContext: pc }), pc);
    expect(d.headline).toMatch(/normal/i);
    expect(d.headline).toMatch(/buy when you need it/i);
  });

  it('explains insufficient_data without inventing numbers', () => {
    const d = describeBuyTiming(assess({ priceContext: null }), null);
    expect(d.headline).toMatch(/not enough price history/i);
    expect(d.detail).not.toMatch(/\d+%/);
  });

  it('omits the coverage sentence when usage is unknown', () => {
    const pc = ctx({ label: 'BAD', delta_pct: 0.2 });
    const input = { priceContext: pc, quantityOnHand: 120, unitsPerDay: null, burnDataPoints: 0 };
    const d = describeBuyTiming(assess(input), pc);
    expect(d.detail).not.toMatch(/days/i);
  });
});
