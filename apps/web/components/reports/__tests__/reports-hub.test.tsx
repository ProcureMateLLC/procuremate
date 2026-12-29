import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ReportsHub } from '../reports-hub';
import { buildReportCards } from '@/lib/reports/hub';
import { spendReportFixture, spendFactFixture } from '@/tests/fixtures/spend-metrics';
describe('spend without inventory', () => {
  it('shows valid unallocated expense when no catalog items exist', () => {
    const cards = buildReportCards({
      spend: spendReportFixture([spendFactFixture()]),
      usage: { monthlyUnits: [], units30d: 0, prevUnits30d: 0, items: [] },
      savings: { totalAnnual: 0, monthly: [], lastMonthAdded: 0 },
      suppliers: { swapsFound: 0 },
    });
    render(
      <ReportsHub
        orgName="Fixture"
        totalItems={0}
        hasPurchasingEvidence
        summary="Recorded purchases"
        cards={cards}
      />,
    );
    expect(screen.getByText('Verified purchase spend')).toBeInTheDocument();
    expect(screen.queryByText('Reports light up once you have data')).toBeNull();
  });
});
