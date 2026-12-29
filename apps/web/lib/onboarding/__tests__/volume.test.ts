import { describe, it, expect } from 'vitest';
import { normalizeVolume, periodLabel, VOLUME_PERIODS } from '../volume';

describe('normalizeVolume', () => {
  it('treats a standing count as its own daily activity level', () => {
    expect(normalizeVolume({ value: 90, noun: 'residents', period: 'standing' })).toEqual({
      dailyVolume: 90,
      operationUnit: 'residents',
    });
  });

  it('passes a per-day rate through unchanged', () => {
    expect(normalizeVolume({ value: 250, noun: 'patients', period: 'day' })).toEqual({
      dailyVolume: 250,
      operationUnit: 'patients per day',
    });
  });

  it('divides a weekly rate by seven', () => {
    const result = normalizeVolume({ value: 70, noun: 'visits', period: 'week' });
    expect(result.dailyVolume).toBeCloseTo(10, 6);
    expect(result.operationUnit).toBe('visits per week');
  });

  it('divides a monthly rate by thirty', () => {
    const result = normalizeVolume({ value: 1200, noun: 'meals', period: 'month' });
    expect(result.dailyVolume).toBeCloseTo(40, 6);
  });

  it('divides a yearly rate by 365 without rounding to zero', () => {
    const result = normalizeVolume({ value: 1200, noun: 'clients', period: 'year' });
    expect(result.dailyVolume).toBeCloseTo(3.2876712, 6);
    expect(result.dailyVolume).toBeGreaterThan(0);
  });

  it('trims and lowercases the noun so the phrase reads naturally', () => {
    expect(
      normalizeVolume({ value: 5, noun: '  Residents ', period: 'standing' }).operationUnit,
    ).toBe('residents');
  });

  it('rejects a non-positive value', () => {
    expect(() => normalizeVolume({ value: 0, noun: 'residents', period: 'day' })).toThrow(
      /greater than zero/i,
    );
    expect(() => normalizeVolume({ value: -3, noun: 'residents', period: 'day' })).toThrow();
  });

  it('rejects an empty noun', () => {
    expect(() => normalizeVolume({ value: 5, noun: '   ', period: 'day' })).toThrow(/noun/i);
  });

  it('labels every period for the dropdown', () => {
    for (const period of VOLUME_PERIODS) {
      expect(periodLabel(period).length).toBeGreaterThan(0);
    }
  });
});
