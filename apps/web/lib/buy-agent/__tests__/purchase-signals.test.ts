import { describe, it, expect } from 'vitest';
import { detectPurchaseSignals, type PurchaseSignalsInput } from '../purchase-signals';
import { computePriceMetrics } from '../price-metrics';
import type { PricePoint } from '../price-context';

const NOW = new Date('2026-08-19T12:00:00Z');
const DAY_MS = 86_400_000;

const daysAgo = (n: number): string => new Date(NOW.getTime() - n * DAY_MS).toISOString();

const point = (cost: number, ago: number, source = 'invoice'): PricePoint => ({
  unitLandedCost: cost,
  packSize: 1,
  source,
  observedAt: daysAgo(ago),
});

/** Steady usage: one -1 change per day for `days` days. */
const steadyUsage = (days: number, perDay = 1) =>
  Array.from({ length: days }, (_, i) => ({
    quantityDelta: -perDay,
    createdAt: new Date(NOW.getTime() - (i + 1) * DAY_MS),
  }));

const input = (over: Partial<PurchaseSignalsInput>): PurchaseSignalsInput => ({
  metrics: computePriceMetrics(over.points ?? [], NOW),
  points: [],
  usage: [],
  unitsPerDay: null,
  coverageDays: null,
  now: NOW,
  ...over,
});

const kinds = (signals: { kind: string }[]) => signals.map((s) => s.kind);

describe('detectPurchaseSignals — price spike', () => {
  // Flat at 10 for months, current jumped to 12.5 (+25% over median).
  const spikePoints = [
    point(12.5, 1),
    ...[10, 10, 10, 10, 10, 10, 10].map((c, i) => point(c, 10 + i * 12)),
  ];

  it('flags an unusual current price vs the historical median', () => {
    const out = detectPurchaseSignals(input({ points: spikePoints, coverageDays: 45 }));
    const spike = out.find((s) => s.kind === 'price_spike');
    expect(spike).toBeDefined();
    expect(spike!.action).not.toMatch(/delay|wait/i); // coverage alone lacks P11's arrival/lead/buffer deadline
    expect(spike!.evidence.join(' ')).toMatch(/25%/);
  });

  it('does not tell a critically low item to wait', () => {
    const out = detectPurchaseSignals(input({ points: spikePoints, coverageDays: 3 }));
    const spike = out.find((s) => s.kind === 'price_spike');
    expect(spike).toBeDefined();
    expect(spike!.action).not.toMatch(/delay|wait/i);
  });

  it('stays silent below the spike threshold', () => {
    const mild = [point(10.5, 1), ...[10, 10, 10, 10, 10].map((c, i) => point(c, 10 + i * 12))];
    expect(kinds(detectPurchaseSignals(input({ points: mild })))).not.toContain('price_spike');
  });

  it('never fires on fewer than 3 observations, whatever they show', () => {
    const sparse = [point(20, 1), point(10, 40)];
    expect(detectPurchaseSignals(input({ points: sparse }))).toEqual([]);
  });

  it('estimates monthly impact when a burn rate exists, omits it otherwise', () => {
    const withBurn = detectPurchaseSignals(
      input({ points: spikePoints, coverageDays: 45, unitsPerDay: 2 }),
    ).find((s) => s.kind === 'price_spike')!;
    // (12.5 current - 10 median) * 2/day * 30 days = 150
    expect(withBurn.estMonthlyImpactUsd).toBe(150);
    const noBurn = detectPurchaseSignals(input({ points: spikePoints, coverageDays: 45 })).find(
      (s) => s.kind === 'price_spike',
    )!;
    expect(noBurn.estMonthlyImpactUsd).toBeNull();
  });
});

describe('detectPurchaseSignals — sustained rise and good price', () => {
  it('flags a steady climb across the 30- and 60-day windows', () => {
    // 8.0 sixty days ago rising ~linearly to 10.0 now (+25%).
    const climb = Array.from({ length: 13 }, (_, i) => point(10 - i * 0.16, 1 + i * 5));
    const out = detectPurchaseSignals(input({ points: climb }));
    const rise = out.find((s) => s.kind === 'sustained_price_rise');
    expect(rise).toBeDefined();
    expect(rise!.action).toMatch(/sooner/i);
  });

  it('flags a clearly good current price vs baseline', () => {
    // Long stretch at 10, current dropped to 8.4 (-16% vs 90d baseline).
    const drop = [point(8.4, 1), ...[10, 10, 10, 10, 10, 10].map((c, i) => point(c, 10 + i * 12))];
    const out = detectPurchaseSignals(input({ points: drop, unitsPerDay: 1 }));
    const good = out.find((s) => s.kind === 'good_price');
    expect(good).toBeDefined();
    expect(good!.estMonthlyImpactUsd).toBeGreaterThan(0);
  });

  it('a spike and a good price never fire together', () => {
    const flat = [10, 10, 10, 10, 10].map((c, i) => point(c, 1 + i * 15));
    const out = detectPurchaseSignals(input({ points: flat }));
    const both = kinds(out);
    expect(both.includes('price_spike') && both.includes('good_price')).toBe(false);
  });
});

describe('detectPurchaseSignals — usage spike', () => {
  it('flags recent demand well above the prior baseline', () => {
    // 1/day for the prior stretch, 3/day over the last 14 days.
    const usage = [
      ...Array.from({ length: 14 }, (_, i) => ({
        quantityDelta: -3,
        createdAt: new Date(NOW.getTime() - (i + 1) * DAY_MS),
      })),
      ...Array.from({ length: 45 }, (_, i) => ({
        quantityDelta: -1,
        createdAt: new Date(NOW.getTime() - (i + 15) * DAY_MS),
      })),
    ];
    const out = detectPurchaseSignals(input({ usage }));
    const spike = out.find((s) => s.kind === 'usage_spike');
    expect(spike).toBeDefined();
    expect(spike!.action).toMatch(/par/i);
  });

  it('stays silent on steady usage', () => {
    expect(kinds(detectPurchaseSignals(input({ usage: steadyUsage(60) })))).not.toContain(
      'usage_spike',
    );
  });

  it('never diagnoses a spike from a handful of events', () => {
    const sparse = [
      { quantityDelta: -5, createdAt: new Date(NOW.getTime() - 2 * DAY_MS) },
      { quantityDelta: -1, createdAt: new Date(NOW.getTime() - 30 * DAY_MS) },
    ];
    expect(kinds(detectPurchaseSignals(input({ usage: sparse })))).not.toContain('usage_spike');
  });
});

describe('detectPurchaseSignals — seasonality', () => {
  const twoAugustSpikes = (): PricePoint[] => {
    const pts: PricePoint[] = [];
    // Nearly three years of monthly observations at 10, with every August at 13,
    // so at least two calendar years are dense enough to qualify.
    for (let m = 1; m <= 34; m++) {
      const at = new Date(NOW.getTime() - m * 30 * DAY_MS);
      const isAugust = at.getUTCMonth() === 7;
      pts.push({
        unitLandedCost: isAugust ? 13 : 10,
        packSize: 1,
        source: 'invoice',
        observedAt: at.toISOString(),
      });
    }
    return pts;
  };

  it('notes a repeated same-month pattern across two cycles', () => {
    const out = detectPurchaseSignals(input({ points: twoAugustSpikes() }));
    const seasonal = out.find((s) => s.kind === 'seasonal_pattern');
    expect(seasonal).toBeDefined();
    expect(seasonal!.confidence).toBe('low');
    expect(seasonal!.evidence.join(' ')).toMatch(/holdout.*not verified/i);
    expect(seasonal!.action).not.toMatch(/stocking up|buy before/i);
  });

  it('never claims seasonality from a single year of data', () => {
    const oneYear = twoAugustSpikes().filter(
      (p) => new Date(p.observedAt) > new Date(NOW.getTime() - 360 * DAY_MS),
    );
    expect(kinds(detectPurchaseSignals(input({ points: oneYear })))).not.toContain(
      'seasonal_pattern',
    );
  });
});

describe('detectPurchaseSignals — honesty about weak data', () => {
  it('returns no signals at all for an empty history', () => {
    expect(detectPurchaseSignals(input({}))).toEqual([]);
  });

  it('labels a thin-history signal low confidence and says why', () => {
    const thin = [point(13, 1), point(10, 20), point(10, 40)];
    const out = detectPurchaseSignals(input({ points: thin }));
    const spike = out.find((s) => s.kind === 'price_spike');
    expect(spike).toBeDefined();
    expect(spike!.confidence).toBe('low');
    expect(spike!.evidence.join(' ')).toMatch(/3 price observations/);
  });

  it('upgrades confidence when two vendors corroborate the move', () => {
    const corroborated = [
      point(13, 1, 'vendor-a'),
      point(12.8, 2, 'vendor-b'),
      ...[10, 10, 10, 10, 10, 10, 10].map((c, i) =>
        point(c, 10 + i * 12, i % 2 ? 'vendor-a' : 'vendor-b'),
      ),
    ];
    const out = detectPurchaseSignals(input({ points: corroborated }));
    const spike = out.find((s) => s.kind === 'price_spike');
    expect(spike).toBeDefined();
    expect(spike!.confidence).toBe('high');
  });
});
