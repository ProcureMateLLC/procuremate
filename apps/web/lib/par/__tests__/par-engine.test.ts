import { describe, it, expect } from 'vitest';
import {
  computePar,
  computeFacilityPars,
  allocatePar,
  roundUpToPack,
  type ConsumptionCoefficient,
} from '../par-engine';
import { proposeTunedPar, confidenceFor } from '../self-tuning';

const gloves: ConsumptionCoefficient = {
  itemKey: 'gloves',
  itemName: 'Nitrile gloves',
  unitsPerActivityPerDay: 0.5, // half a glove-box per cover per day
  packSize: 10,
  scalesWithActivity: true,
};

describe('roundUpToPack', () => {
  it('rounds up to the next whole pack', () => {
    expect(roundUpToPack(0, 10)).toBe(0);
    expect(roundUpToPack(1, 10)).toBe(10);
    expect(roundUpToPack(11, 10)).toBe(20);
    expect(roundUpToPack(20, 10)).toBe(20);
  });
  it('treats packSize ≤ 0 as 1', () => {
    expect(roundUpToPack(3.2, 0)).toBe(4);
  });
});

describe('computePar', () => {
  it('applies activity × coefficient × days × buffer, rounded to a pack', () => {
    // 100 covers × 0.5 = 50/day × 3 days × 1.1 buffer = 165 → pack 10 → 170.
    const par = computePar(gloves, { dailyActivity: 100, daysOfSupply: 3, buffer: 0.1 });
    expect(par).toBe(170);
  });
  it('is 0 when there is no activity or no consumption', () => {
    expect(computePar(gloves, { dailyActivity: 0, daysOfSupply: 3, buffer: 0.1 })).toBe(0);
    expect(
      computePar(
        { ...gloves, unitsPerActivityPerDay: 0 },
        { dailyActivity: 100, daysOfSupply: 3, buffer: 0.1 },
      ),
    ).toBe(0);
  });
  it('always holds at least one pack when any demand exists', () => {
    const tiny = computePar(gloves, { dailyActivity: 1, daysOfSupply: 1, buffer: 0 });
    expect(tiny).toBe(10); // 0.5 → rounds up to one pack
  });
});

describe('computeFacilityPars', () => {
  it('computes a line per library item', () => {
    const lines = computeFacilityPars(
      [
        gloves,
        { ...gloves, itemKey: 'masks', itemName: 'Masks', unitsPerActivityPerDay: 1, packSize: 50 },
      ],
      { dailyActivity: 100, daysOfSupply: 7, buffer: 0 },
    );
    expect(lines.map((l) => l.itemKey)).toEqual(['gloves', 'masks']);
    expect(lines[1]).toMatchObject({ itemName: 'Masks', facilityPar: 700 });
  });
});

describe('allocatePar', () => {
  it('splits a facility par across rooms by weight, each rounded up to a pack', () => {
    const alloc = allocatePar(100, 10, [
      { roomId: 'central', weight: 3 },
      { roomId: 'station', weight: 1 },
    ]);
    // 75 / 25 → packs of 10 → 80 / 30 (rounded up; sum ≥ facility par by design).
    expect(alloc).toEqual([
      { roomId: 'central', par: 80 },
      { roomId: 'station', par: 30 },
    ]);
  });
  it('returns zeros when there is no weight or no par', () => {
    expect(allocatePar(0, 10, [{ roomId: 'a', weight: 1 }])).toEqual([{ roomId: 'a', par: 0 }]);
    expect(allocatePar(100, 10, [{ roomId: 'a', weight: 0 }])).toEqual([{ roomId: 'a', par: 0 }]);
  });
});

describe('self-tuning', () => {
  it('weights observed data more as the sample grows', () => {
    const small = proposeTunedPar({
      benchmarkPar: 100,
      observedDailyBurn: 20,
      daysOfSupply: 3,
      buffer: 0,
      packSize: 10,
      sampleDays: 2,
    });
    const big = proposeTunedPar({
      benchmarkPar: 100,
      observedDailyBurn: 20,
      daysOfSupply: 3,
      buffer: 0,
      packSize: 10,
      sampleDays: 60,
    });
    expect(big.observedWeight).toBeGreaterThan(small.observedWeight);
  });

  it('converges toward the observed par with a large sample', () => {
    // observed: 20/day × 3 days = 60. With lots of data the suggestion nears 60.
    const p = proposeTunedPar({
      benchmarkPar: 200,
      observedDailyBurn: 20,
      daysOfSupply: 3,
      buffer: 0,
      packSize: 10,
      sampleDays: 120,
    });
    expect(p.suggestedPar).toBeLessThan(120);
    expect(p.suggestedPar).toBeGreaterThanOrEqual(60);
    expect(p.confidence).toBe('high');
    expect(p.shouldPropose).toBe(true);
  });

  it('does not propose a nudge on a tiny sample or trivial delta', () => {
    const noisy = proposeTunedPar({
      benchmarkPar: 100,
      observedDailyBurn: 33,
      daysOfSupply: 3,
      buffer: 0,
      packSize: 10,
      sampleDays: 3,
    });
    expect(noisy.shouldPropose).toBe(false);

    const steady = proposeTunedPar({
      benchmarkPar: 100,
      observedDailyBurn: 100 / 3, // observed par ≈ 100 → no meaningful change
      daysOfSupply: 3,
      buffer: 0,
      packSize: 10,
      sampleDays: 40,
    });
    expect(steady.shouldPropose).toBe(false);
  });

  it('maps sample size to confidence tiers', () => {
    expect(confidenceFor(5)).toBe('low');
    expect(confidenceFor(15)).toBe('medium');
    expect(confidenceFor(45)).toBe('high');
  });
});
