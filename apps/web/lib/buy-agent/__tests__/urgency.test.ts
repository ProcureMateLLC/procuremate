import { describe, it, expect } from 'vitest';
import { computeUrgency, proposeReorderThreshold, defaultLeadDays } from '../urgency';

describe('defaultLeadDays', () => {
  it('returns 7 for pharmacy/medical categories', () => {
    expect(defaultLeadDays('pharmacy')).toBe(7);
    expect(defaultLeadDays('medical_supply')).toBe(7);
  });

  it('returns 3 for general categories', () => {
    expect(defaultLeadDays('cleaning')).toBe(3);
    expect(defaultLeadDays(null)).toBe(3);
  });

  it('is case-insensitive for category matching', () => {
    expect(defaultLeadDays('PHARMACY')).toBe(7);
    expect(defaultLeadDays('Medical_Supply')).toBe(7);
  });
});

describe('computeUrgency', () => {
  it('returns low with null stockout when burn rate is null', () => {
    expect(computeUrgency(null, 100, 3)).toEqual({ urgency: 'low', daysUntilStockout: null });
  });

  it('returns low with null stockout when burn rate is 0', () => {
    expect(computeUrgency(0, 100, 3)).toEqual({ urgency: 'low', daysUntilStockout: null });
  });

  it('returns low with null stockout when qoh is 0', () => {
    expect(computeUrgency(1, 0, 3)).toEqual({ urgency: 'low', daysUntilStockout: null });
  });

  it('returns critical when stockout <= lead days', () => {
    // burnRate=10/day, qoh=20 → 2 days. leadDays=3 → 2 <= 3 → critical
    const result = computeUrgency(10, 20, 3);
    expect(result.urgency).toBe('critical');
    expect(result.daysUntilStockout).toBe(2);
  });

  it('returns high when stockout <= lead days * 2', () => {
    // burnRate=1/day, qoh=5 → 5 days. leadDays=3 → 5 <= 6 → high
    const result = computeUrgency(1, 5, 3);
    expect(result.urgency).toBe('high');
    expect(result.daysUntilStockout).toBe(5);
  });

  it('returns medium when stockout <= lead days * 4', () => {
    // burnRate=1/day, qoh=10 → 10 days. leadDays=3 → 10 <= 12 → medium
    const result = computeUrgency(1, 10, 3);
    expect(result.urgency).toBe('medium');
    expect(result.daysUntilStockout).toBe(10);
  });

  it('returns low when stockout > lead days * 4', () => {
    // burnRate=1/day, qoh=100 → 100 days. leadDays=3 → 100 > 12 → low
    const result = computeUrgency(1, 100, 3);
    expect(result.urgency).toBe('low');
    expect(result.daysUntilStockout).toBe(100);
  });

  it('floors fractional days when computing stockout', () => {
    // 11/3 = 3.67 → floor = 3 days → 3 <= 3 (leadDays) → critical
    const result = computeUrgency(3, 11, 3);
    expect(result.daysUntilStockout).toBe(3);
    expect(result.urgency).toBe('critical');
  });
});

describe('proposeReorderThreshold', () => {
  it('returns ceil(burnRate * leadDays * 1.5)', () => {
    expect(proposeReorderThreshold(2, 3)).toBe(9);
    expect(proposeReorderThreshold(1.5, 7)).toBe(16);
  });

  it('returns at least 1', () => {
    expect(proposeReorderThreshold(0.01, 1)).toBeGreaterThanOrEqual(1);
  });
});
