import { describe, it, expect } from 'vitest';
import { computeBurnRate, type QuantityChange } from '../burn-rate';

function change(quantityDelta: number, daysAgo = 1): QuantityChange {
  const createdAt = new Date(Date.now() - daysAgo * 86400 * 1000);
  return { quantityDelta, createdAt };
}

describe('computeBurnRate', () => {
  it('does not dilute seven verified days with 53 unobserved days in a 60-day import', () => {
    const coverage = {
      version: 'consumption-coverage-v1',
      sourceKey: 'fixture-source',
      evidenceId: 'coverage-attestation-1',
      ownAnalytics: true,
      verifiedFrom: '2026-10-18T00:00:00Z',
      verifiedThrough: '2026-10-25T00:00:00Z',
      interruptions: [],
    };
    const changes = ['19', '21', '24'].map((day) => ({
      quantityDelta: -7,
      createdAt: new Date(`2026-10-${day}T12:00:00Z`),
      usage: {
        seriesKey: 'item-1',
        precision: 'instant' as const,
        subtype: 'sale' as const,
        coverage,
        window: { start: '2026-08-26T00:00:00Z', end: '2026-10-25T00:00:00Z' },
      },
    }));
    expect(computeBurnRate(changes, 60).unitsPerDay).toBe(3);
  });

  it('withholds a precise rate when production history has no verified coverage', () => {
    const changes = [-7, -7, -7].map((quantityDelta) => ({
      ...change(quantityDelta),
      usage: {
        seriesKey: 'item-1',
        precision: 'recorded_local' as const,
        subtype: 'unknown' as const,
        coverage: null,
        window: { start: '2026-08-26T00:00:00Z', end: '2026-10-25T00:00:00Z' },
      },
    }));
    expect(computeBurnRate(changes, 60).unitsPerDay).toBeNull();
  });

  it('returns null when no changes at all (new item, no history)', () => {
    expect(computeBurnRate([], 60)).toEqual({ unitsPerDay: null, dataPoints: 0 });
  });

  it('returns 0 when history exists but no consumption events', () => {
    const changes = [change(10), change(20), change(5), change(15), change(8)];
    expect(computeBurnRate(changes, 60)).toEqual({ unitsPerDay: 0, dataPoints: 0 });
  });

  it('returns null when fewer than 3 consumption events', () => {
    const changes = [change(-5), change(-3), change(20)];
    expect(computeBurnRate(changes, 60)).toEqual({ unitsPerDay: null, dataPoints: 2 });
  });

  it('computes units/day from 3+ consumption events', () => {
    const changes = [change(-10), change(-10), change(-10), change(100)];
    const result = computeBurnRate(changes, 60);
    expect(result.unitsPerDay).toBeCloseTo(0.5);
    expect(result.dataPoints).toBe(3);
  });

  it('ignores positive deltas (restocks) in the rate calculation', () => {
    const changes = [change(-5), change(-5), change(-5), change(999)];
    const result = computeBurnRate(changes, 30);
    expect(result.unitsPerDay).toBeCloseTo(0.5);
  });

  it('counts each consumption event separately, not just presence', () => {
    const changes = [change(-1), change(-1), change(-1), change(-1), change(-1)];
    const result = computeBurnRate(changes, 60);
    expect(result.dataPoints).toBe(5);
    expect(result.unitsPerDay).toBeCloseTo(5 / 60);
  });
});
