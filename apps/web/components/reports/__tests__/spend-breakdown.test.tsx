import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SpendBreakdown } from '../spend-breakdown';
import { spendFactFixture, spendMetricFixture } from '@/tests/fixtures/spend-metrics';

describe('spend breakdown', () => {
  it('shows exact separate currencies and an export with the same scope', () => {
    const metrics = spendMetricFixture(undefined, [
      spendFactFixture(),
      spendFactFixture({
        id: '10000000-0000-4000-8000-000000000002',
        currency: 'KWD',
        exponent: 3,
        amountMinor: '1234',
      }),
    ]);
    render(<SpendBreakdown metrics={metrics} title="Verified purchases" evidence />);
    expect(screen.getAllByText('USD 400.00').length).toBeGreaterThan(0);
    expect(screen.getAllByText('KWD 1.234').length).toBeGreaterThan(0);
    expect(screen.getByText(/source coverage is not yet certified/)).toBeVisible();
    const href = screen.getByRole('link', { name: /download all/i }).getAttribute('href')!;
    expect(JSON.parse(new URL(href, 'http://fixture').searchParams.get('request')!)).toEqual(
      metrics.request,
    );
    expect(screen.getAllByText(/Quantity unknown/).length).toBe(2);
  });
  it('shows unknown totals alongside their known portion without saying zero spend', () => {
    const metrics = spendMetricFixture(undefined, [spendFactFixture({ amountMinor: null })]);
    render(<SpendBreakdown metrics={metrics} title="Purchases" evidence />);
    expect(screen.getAllByText('USD amount unknown').length).toBeGreaterThan(0);
    expect(screen.getByText(/Known portion: USD 0.00/)).toBeVisible();
  });
});
