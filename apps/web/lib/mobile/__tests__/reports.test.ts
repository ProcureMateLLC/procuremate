import { spendReportFixture } from '@/tests/fixtures/spend-metrics';
import type { HubInput } from '@/lib/reports/hub';
import { describe, expect, it } from 'vitest';
import { buildMobileReports } from '../reports';

const emptyHub: HubInput = {
  usage: { monthlyUnits: [0, 0, 0, 0, 0, 0], units30d: 0, prevUnits30d: 0, items: [] },
  savings: { totalAnnual: 0, monthly: [0, 0, 0, 0, 0, 0], lastMonthAdded: 0 },
  spend: spendReportFixture(),
  suppliers: { swapsFound: 0 },
};

describe('buildMobileReports', () => {
  it('preserves all four shared report cards without desktop hrefs', () => {
    const result = buildMobileReports(emptyHub);

    expect(result.truncated).toBe(false);
    expect(result.summary).toBe('Your usage report lights up as counts come in.');
    expect(result.cards.map((card) => card.key)).toEqual([
      'usage',
      'savings',
      'spend',
      'suppliers',
    ]);
    expect(result.cards[0]).toMatchObject({
      metric: '0',
      unit: 'units',
      series: [0, 0, 0, 0, 0, 0],
      seriesKind: 'line',
      trend: 'flat',
      deltaLabel: null,
      takeaway: 'No consumption recorded in this window yet.',
    });
    expect(result.cards[1]).toMatchObject({
      metric: '$0',
      unit: null,
      takeaway: 'Tracked from your invoices — none yet.',
    });
    expect(result.cards.every((card) => !('href' in card))).toBe(true);
  });

  it('propagates partial-data truth from bounded report reads', () => {
    expect(buildMobileReports({ ...emptyHub, truncated: true }).truncated).toBe(true);
  });
});
