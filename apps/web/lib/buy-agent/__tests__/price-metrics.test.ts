import { describe, expect, it } from 'vitest';
import { computePriceMetrics, describeVsUsual } from '../price-metrics';
import { computePriceContext, type PricePoint } from '../price-context';

const NOW = new Date('2026-07-01T00:00:00.000Z');
const daysAgo = (n: number): string => new Date(NOW.getTime() - n * 86_400_000).toISOString();

// Newest-first order is NOT assumed by the function; pass in arbitrary order.
const pt = (unitLandedCost: number, ago: number, source: string | null = null): PricePoint => ({
  unitLandedCost,
  packSize: 1,
  source,
  observedAt: daysAgo(ago),
});

describe('computePriceMetrics', () => {
  it('never uses future or invalid-dated observations as current price, trend or baseline', () => {
    const actual = computePriceMetrics([pt(10, 1), pt(9, 30)], NOW);
    expect(
      computePriceMetrics(
        [pt(900, -10), { ...pt(800, 5), observedAt: 'invalid' }, pt(10, 1), pt(9, 30)],
        NOW,
      ),
    ).toEqual(actual);
  });
  it('returns all-null metrics with sampleSize 0 for empty input', () => {
    const m = computePriceMetrics([], NOW);
    expect(m).toEqual({
      sampleSize: 0,
      current: null,
      currentObservedAt: null,
      low: null,
      high: null,
      average: null,
      median: null,
      trend30: null,
      trend60: null,
      trend90: null,
      volatility: null,
      lastChange: null,
      pctFromBaseline: null,
    });
  });

  it('ignores non-finite / non-positive observations', () => {
    const m = computePriceMetrics([pt(0, 1), pt(-5, 2), pt(10, 3)], NOW);
    expect(m.sampleSize).toBe(1);
    expect(m.current).toBe(10);
  });

  it('summarizes a single observation and nulls what needs >=2 points', () => {
    const m = computePriceMetrics([pt(10, 2)], NOW);
    expect(m.sampleSize).toBe(1);
    expect(m.current).toBe(10);
    expect(m.currentObservedAt).toBe(daysAgo(2));
    expect(m.low).toBe(10);
    expect(m.high).toBe(10);
    expect(m.average).toBe(10);
    expect(m.median).toBe(10);
    expect(m.volatility).toBeNull(); // needs >=2 points
    expect(m.trend30).toBeNull(); // needs >=2 in-window
    expect(m.lastChange).toBeNull(); // needs an actual move
  });

  it('picks current from the most-recent observation regardless of input order', () => {
    const m = computePriceMetrics([pt(8, 10), pt(12, 1), pt(9, 30)], NOW);
    expect(m.current).toBe(12);
    expect(m.currentObservedAt).toBe(daysAgo(1));
  });

  it('computes low/high/average/median over all points', () => {
    const m = computePriceMetrics([pt(10, 1), pt(20, 2), pt(30, 3)], NOW);
    expect(m.low).toBe(10);
    expect(m.high).toBe(30);
    expect(m.average).toBe(20);
    expect(m.median).toBe(20);
    const even = computePriceMetrics([pt(10, 1), pt(20, 2), pt(30, 3), pt(40, 4)], NOW);
    expect(even.median).toBe(25);
  });

  it('flags a rising series as rising across windows', () => {
    const rising = [pt(10, 80), pt(11, 60), pt(12, 40), pt(13, 20), pt(14, 1)];
    const m = computePriceMetrics(rising, NOW);
    expect(m.trend90!.direction).toBe('rising');
    expect(m.trend90!.changePct).toBeGreaterThan(0);
    expect(m.trend30!.direction).toBe('rising');
  });

  it('flags a falling series as falling', () => {
    const falling = [pt(14, 80), pt(13, 60), pt(12, 40), pt(11, 20), pt(10, 1)];
    const m = computePriceMetrics(falling, NOW);
    expect(m.trend90!.direction).toBe('falling');
    expect(m.trend90!.changePct).toBeLessThan(0);
  });

  it('flags a flat series (sub-threshold drift) as flat', () => {
    const flat = [pt(10.0, 80), pt(10.01, 60), pt(9.99, 40), pt(10.0, 20), pt(10.01, 1)];
    const m = computePriceMetrics(flat, NOW);
    expect(m.trend90!.direction).toBe('flat');
  });

  it('orders volatility: stable series below swingy series', () => {
    const stable = computePriceMetrics([pt(10, 1), pt(10.1, 2), pt(9.9, 3)], NOW);
    const swingy = computePriceMetrics([pt(5, 1), pt(15, 2), pt(10, 3)], NOW);
    expect(stable.volatility).toBeLessThan(swingy.volatility!);
  });

  it('reports the most recent real move and skips no-op repeats', () => {
    // newest -> oldest: 10 (d0), 10 (d2), 12 (d5): the real last move is 12 -> 10 at d2.
    const m = computePriceMetrics([pt(10, 0), pt(10, 2), pt(12, 5)], NOW);
    expect(m.lastChange).toEqual({
      fromPrice: 12,
      toPrice: 10,
      changePct: -0.1667,
      at: daysAgo(2),
    });
  });

  it('slices trend windows by observedAt at the 30-day boundary', () => {
    // one point inside 30d, one exactly at 30d (included), one at 31d (excluded from 30d).
    const pts = [pt(10, 1), pt(11, 30), pt(12, 31)];
    const m = computePriceMetrics(pts, NOW);
    expect(m.trend30!.sampleSize).toBe(2); // 1d and 30d
    expect(m.trend60!.sampleSize).toBe(3); // all three
  });

  it('pctFromBaseline equals the shared price-context delta_pct over the 90d window', () => {
    const pts = [pt(12, 80), pt(11, 40), pt(9, 1)];
    const m = computePriceMetrics(pts, NOW);
    const ctx = computePriceContext({
      history: pts,
      currentLanded: 9,
      otherLiveOffers: [],
    });
    expect(m.pctFromBaseline).toBe(ctx!.delta_pct);
  });
});

// One sentence for "is this the usual price?", shared by the item page's pill
// and the phone's price summary so the two cannot word it differently.
describe('describeVsUsual', () => {
  it.each([
    [-0.125, '12.5% below usual'],
    [-0.1, '10% below usual'],
    [0.03, '3% above usual'],
    [0.236, '23.6% above usual'],
    [0, 'at the usual price'],
  ])('%s reads %s', (pct, label) => {
    expect(describeVsUsual(pct)).toBe(label);
  });

  it('says nothing without a baseline', () => {
    expect(describeVsUsual(null)).toBeNull();
  });
});
