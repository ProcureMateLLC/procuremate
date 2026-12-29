import { describe, expect, it } from 'vitest';
import {
  spendCoverage,
  spendHeadline,
  spendPercent,
  spendSeries,
  spendTrend,
} from '../spend-report';
import {
  goldenSpendFacts,
  spendFactFixture,
  spendReportFixture,
} from '@/tests/fixtures/spend-metrics';

describe('exact report presentation', () => {
  it('qualifies each evidence view even when pagination covers every recorded fact', () => {
    const report = spendReportFixture(goldenSpendFacts);
    expect(report.current.coverage.complete).toBe(true);
    expect(spendCoverage(report.current)).toContain('Captured spend');
    expect(spendCoverage(report.current)).toContain('not all company spending');
    expect(spendCoverage(report.cash)).toContain('Captured payment evidence');
    expect(spendCoverage(report.commitments)).toContain('Captured order evidence');
    for (const metrics of [report.current, report.cash, report.commitments])
      expect(spendCoverage(metrics)).toContain('source coverage is not yet certified');
  });
  it('keeps exact money in labels while using chart numbers only when safely representable', () => {
    const report = spendReportFixture(goldenSpendFacts);
    expect(spendHeadline(report.current)).toBe('USD 500.00');
    expect(spendSeries(report)).toEqual([0, 0, 0, 0, 350, 400]);
    expect(spendTrend(report)).toEqual({ trend: 'up', label: '▲ 100%' });
    const huge = spendReportFixture([
      spendFactFixture({ amountMinor: '99999999999999999999999999999999999999' }),
    ]);
    expect(spendSeries(huge)).toEqual([]);
    expect(spendHeadline(huge.current)).toBe(
      'USD 999,999,999,999,999,999,999,999,999,999,999,999.99',
    );
  });
  it('does not guess a currency for no facts or plot unknown basis amounts', () => {
    expect(spendHeadline(spendReportFixture().current)).toBe('No verified facts');
    const unknown = spendReportFixture([spendFactFixture({ amountMinor: null })]);
    expect(spendHeadline(unknown.current)).toBe('USD amount unknown');
    expect(spendSeries(unknown)).toEqual([]);
    expect(spendTrend(unknown).label).toBeNull();
  });
  it('computes percentages from integer money without FX or denominator assumptions', () => {
    const total = { currency: 'USD', exponent: 2, amountMinor: '3000000000000000000000' };
    expect(spendPercent({ ...total, amountMinor: '1000000000000000000000' }, total)).toBe(33);
    expect(spendPercent(total, { ...total, currency: 'JPY' })).toBeNull();
    expect(spendPercent(total, { ...total, amountMinor: '0' })).toBeNull();
  });
});
