import { describe, it, expect } from 'vitest';
import {
  computePriceContext,
  DEFAULT_PRICE_CONTEXT_CONFIG,
  type PricePoint,
  type PriceContextInput,
} from '../price-context';

function point(overrides: Partial<PricePoint> = {}): PricePoint {
  return {
    unitLandedCost: 1.0,
    packSize: 1,
    source: 'research',
    observedAt: '2026-05-01T00:00:00.000Z',
    ...overrides,
  };
}

function input(overrides: Partial<PriceContextInput> = {}): PriceContextInput {
  return {
    history: [point(), point(), point()],
    currentLanded: 1.0,
    otherLiveOffers: [],
    ...overrides,
  };
}

describe('computePriceContext — labels', () => {
  it('GOOD when current is >= 8% below the baseline', () => {
    const pc = computePriceContext(
      input({ history: [point({ unitLandedCost: 1 }), point(), point()], currentLanded: 0.9 }),
    );
    expect(pc?.label).toBe('GOOD');
    expect(pc?.delta_pct).toBeCloseTo(-0.1, 5);
  });

  it('BAD when current is >= 8% above the baseline', () => {
    const pc = computePriceContext(input({ currentLanded: 1.1 }));
    expect(pc?.label).toBe('BAD');
  });

  it('FAIR inside the threshold band', () => {
    const pc = computePriceContext(input({ currentLanded: 1.04 }));
    expect(pc?.label).toBe('FAIR');
  });

  it('GOOD boundary: exactly -8% is GOOD (<= -threshold)', () => {
    const pc = computePriceContext(input({ currentLanded: 0.92 }));
    expect(pc?.label).toBe('GOOD');
  });

  it('BAD boundary: exactly +8% is BAD (>= threshold)', () => {
    const pc = computePriceContext(input({ currentLanded: 1.08 }));
    expect(pc?.label).toBe('BAD');
  });
});

describe('computePriceContext — baseline source', () => {
  it('uses volume-weighted history when sample_size >= minSamples', () => {
    // Two points: $1 over a 1-pack, $2 over a 9-pack → weighted avg = (1*1+2*9)/10 = 1.9
    const pc = computePriceContext({
      history: [
        point({ unitLandedCost: 1, packSize: 1 }),
        point({ unitLandedCost: 2, packSize: 9 }),
        point({ unitLandedCost: 2, packSize: 0 }), // 0 weight floors to 1
      ],
      currentLanded: 1.9,
      otherLiveOffers: [],
    });
    expect(pc?.baseline_source).toBe('history');
    expect(pc?.sample_size).toBe(3);
    // weighted = (1*1 + 2*9 + 2*1)/(1+9+1) = 21/11 ≈ 1.909
    expect(pc?.baseline_landed).toBeCloseTo(1.909, 2);
  });

  it('falls back to the latest invoice price below minSamples', () => {
    const pc = computePriceContext({
      history: [
        point({ unitLandedCost: 5, source: 'research', observedAt: '2026-04-01T00:00:00Z' }),
        point({ unitLandedCost: 2, source: 'invoice', observedAt: '2026-05-10T00:00:00Z' }),
      ],
      currentLanded: 1.8,
      otherLiveOffers: [],
    });
    expect(pc?.baseline_source).toBe('invoice_fallback');
    expect(pc?.baseline_landed).toBe(2);
    expect(pc?.sample_size).toBe(1);
    expect(pc?.label).toBe('GOOD'); // 1.8 vs 2 → -10%
  });

  it('falls back to the latest point when no invoice row exists below minSamples', () => {
    const pc = computePriceContext({
      history: [point({ unitLandedCost: 3, observedAt: '2026-05-20T00:00:00Z' })],
      currentLanded: 3,
      otherLiveOffers: [],
    });
    expect(pc?.baseline_source).toBe('invoice_fallback');
    expect(pc?.baseline_landed).toBe(3);
  });
});

describe('computePriceContext — null / spread', () => {
  it('returns null when there is no current price', () => {
    expect(computePriceContext(input({ currentLanded: null }))).toBeNull();
  });

  it('returns null when there is no usable history at all', () => {
    expect(computePriceContext({ history: [], currentLanded: 1, otherLiveOffers: [] })).toBeNull();
  });

  it('computes vendor_spread_pct vs the median of other live offers', () => {
    const pc = computePriceContext(input({ currentLanded: 0.9, otherLiveOffers: [1.0, 1.2] }));
    // median([1.0, 1.2]) = 1.1; (0.9 - 1.1)/1.1 ≈ -0.1818
    expect(pc?.vendor_spread_pct).toBeCloseTo(-0.1818, 3);
  });

  it('vendor_spread_pct is null with no peers', () => {
    const pc = computePriceContext(input({ otherLiveOffers: [] }));
    expect(pc?.vendor_spread_pct).toBeNull();
  });

  it('respects custom thresholds', () => {
    const pc = computePriceContext(input({ currentLanded: 0.97 }), {
      ...DEFAULT_PRICE_CONTEXT_CONFIG,
      goodThreshold: 0.02,
    });
    expect(pc?.label).toBe('GOOD'); // -3% beats a 2% good threshold
  });
});
