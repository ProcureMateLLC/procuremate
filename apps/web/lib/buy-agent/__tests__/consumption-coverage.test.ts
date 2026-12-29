import { describe, expect, it } from 'vitest';
import type { QuantityChange } from '../burn-rate';
import { analyzeConsumption, consumptionCoverageLabel } from '../consumption-coverage';

const coverage = {
  version: 'consumption-coverage-v1',
  sourceKey: 'source-a',
  evidenceId: 'coverage-a',
  ownAnalytics: true,
  verifiedFrom: '2026-10-18T00:00:00Z',
  verifiedThrough: '2026-10-25T00:00:00Z',
  interruptions: [],
};
function uses(context: unknown = coverage): QuantityChange[] {
  return [19, 21, 24].map((day) => ({
    quantityDelta: -7,
    createdAt: new Date(`2026-10-${day}T12:00:00Z`),
    usage: {
      seriesKey: 'item-a',
      precision: 'instant',
      subtype: 'sale',
      coverage: context,
      window: { start: '2026-08-26T00:00:00Z', end: '2026-10-25T00:00:00Z' },
    },
  }));
}
describe('verified consumption coverage', () => {
  it('uses the verified denominator and retains original units/subtypes', () => {
    expect(analyzeConsumption(uses())).toEqual({
      status: 'partial',
      observedUnits: 21,
      coveredDays: 7,
      dataPoints: 3,
      unitsPerDay: 3,
      reasons: [],
      subtypes: { sale: 21, waste: 0, internal_consumption: 0, unknown: 0 },
    });
  });
  it('keeps older observed use on the timeline without adding it to a seven-day numerator', () => {
    const changes = uses();
    changes.push({
      ...changes[0]!,
      quantityDelta: -90,
      createdAt: new Date('2026-08-27T12:00:00Z'),
    });
    expect(analyzeConsumption(changes)).toMatchObject({
      observedUnits: 111,
      unitsPerDay: 3,
      coveredDays: 7,
      dataPoints: 3,
    });
  });
  it.each(['missing_sync', 'closed', 'stockout'])(
    'withholds a precise rate for a %s interval',
    (reason) => {
      const result = analyzeConsumption(
        uses({
          ...coverage,
          interruptions: [
            { from: '2026-10-20T00:00:00Z', through: '2026-10-21T00:00:00Z', reason },
          ],
        }),
      );
      expect(result.status).toBe('interrupted');
      expect(result.unitsPerDay).toBeNull();
      expect(result.reasons).toContain(reason);
    },
  );
  it.each([
    null,
    {},
    { ...coverage, ownAnalytics: false },
    { ...coverage, verifiedThrough: '2026-10-19T00:00:00Z' },
  ])('does not invent covered days or extrapolate stale/restricted evidence', (context) => {
    expect(analyzeConsumption(uses(context)).unitsPerDay).toBeNull();
  });
  it('sums independent item rates using each item denominator, not a union across rooms', () => {
    const second = uses({ ...coverage, verifiedFrom: '2026-10-11T00:00:00Z' }).map((c) => ({
      ...c,
      usage: { ...c.usage!, seriesKey: 'item-b' },
    }));
    expect(analyzeConsumption([...uses(), ...second])).toMatchObject({
      unitsPerDay: 4.5,
      dataPoints: 6,
    });
  });
  it('holds conflicting sources or day-only precision and explicitly qualifies empty history', () => {
    const conflict = uses();
    conflict[0]!.usage!.coverage = { ...coverage, sourceKey: 'other-source' };
    expect(analyzeConsumption(conflict).reasons).toContain('source_conflict');
    const dateOnly = uses().map((c) => ({
      ...c,
      usage: { ...c.usage!, precision: 'date' as const },
    }));
    expect(analyzeConsumption(dateOnly).unitsPerDay).toBeNull();
    expect(consumptionCoverageLabel(analyzeConsumption([]))).toContain('not observed zero');
  });
  it('does not let duplicate attestation intervals multiply verified days', () => {
    const result = analyzeConsumption([...uses(), ...uses()]);
    expect(result.coveredDays).toBe(7);
    // Distinct usage events still count; source-object deduplication belongs to intake.
    expect(result.unitsPerDay).toBe(6);
  });
});
