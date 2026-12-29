import { describe, expect, it } from 'vitest';
import {
  computeVendorScorecard,
  EMPTY_VENDOR_SCORECARD,
  type VendorOrderObservation,
} from '../scorecard';

const obs = (over: Partial<VendorOrderObservation> = {}): VendorOrderObservation => ({
  purchasedAt: '2026-06-01T00:00:00.000Z',
  receivedAt: '2026-06-04T00:00:00.000Z', // 3 days later
  expectedQty: 10,
  receivedQty: 10,
  reconcileStatus: 'match',
  leadDays: 3,
  ...over,
});

describe('computeVendorScorecard', () => {
  it('returns the empty scorecard for no observations', () => {
    expect(computeVendorScorecard([])).toEqual(EMPTY_VENDOR_SCORECARD);
    expect(EMPTY_VENDOR_SCORECARD.confidence).toBe('none');
    expect(EMPTY_VENDOR_SCORECARD.fillRate).toBeNull();
  });

  it('averages fill rate across short and over deliveries', () => {
    const r = computeVendorScorecard([
      obs({ receivedQty: 5, reconcileStatus: 'short' }), // 0.5
      obs({ receivedQty: 12, reconcileStatus: 'over' }), // 1.2
    ]);
    expect(r.fillRate).toBe(0.85);
    expect(r.shortCount).toBe(1);
    expect(r.overCount).toBe(1);
    expect(r.matchCount).toBe(0);
  });

  it('counts on-time as received at/before purchased + leadDays; late is not', () => {
    const onTime = computeVendorScorecard([
      obs({
        purchasedAt: '2026-06-01T00:00:00.000Z',
        receivedAt: '2026-06-04T00:00:00.000Z',
        leadDays: 3,
      }), // exactly 3d
    ]);
    expect(onTime.onTimePct).toBe(1);
    const late = computeVendorScorecard([
      obs({
        purchasedAt: '2026-06-01T00:00:00.000Z',
        receivedAt: '2026-06-05T00:00:00.000Z',
        leadDays: 3,
      }), // 4d
    ]);
    expect(late.onTimePct).toBe(0);
  });

  it('computes average cycle days', () => {
    const r = computeVendorScorecard([
      obs({ purchasedAt: '2026-06-01T00:00:00.000Z', receivedAt: '2026-06-06T00:00:00.000Z' }), // 5d
      obs({ purchasedAt: '2026-06-01T00:00:00.000Z', receivedAt: '2026-06-03T00:00:00.000Z' }), // 2d
    ]);
    expect(r.avgCycleDays).toBe(3.5);
  });

  it('assigns confidence by order count', () => {
    const n = (count: number) => computeVendorScorecard(Array.from({ length: count }, () => obs()));
    expect(n(1).confidence).toBe('low');
    expect(n(2).confidence).toBe('low');
    expect(n(3).confidence).toBe('medium');
    expect(n(7).confidence).toBe('medium');
    expect(n(8).confidence).toBe('high');
  });

  it('excludes observations with expectedQty 0 or non-finite dates', () => {
    const r = computeVendorScorecard([
      obs({ expectedQty: 0 }),
      obs({ purchasedAt: 'not-a-date' }),
      obs(), // the only valid one
    ]);
    expect(r.orders).toBe(1);
  });
});
