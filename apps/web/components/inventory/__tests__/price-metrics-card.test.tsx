import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PriceMetricsCard } from '../price-metrics-card';
import type { PriceMetrics } from '@/lib/buy-agent/price-metrics';
import type { BuyTimingReport } from '@/lib/buy-agent/buy-timing-load';

const NOW = '2026-07-13T12:00:00.000Z';

const metrics = (over: Partial<PriceMetrics> = {}): PriceMetrics => ({
  sampleSize: 8,
  current: 10,
  currentObservedAt: '2026-07-10T00:00:00Z',
  low: 8,
  high: 14,
  average: 11,
  median: 10.5,
  trend30: null,
  trend60: null,
  trend90: null,
  volatility: 0.1,
  lastChange: null,
  pctFromBaseline: 0,
  ...over,
});

const timing = (over: Partial<BuyTimingReport> = {}): BuyTimingReport => ({
  itemName: 'Gloves',
  priceContext: {
    label: 'FAIR',
    current_landed: 10,
    baseline_landed: 10,
    delta_pct: 0,
    vendor_spread_pct: null,
    sample_size: 10,
    baseline_source: 'history',
  },
  coverageDays: 30,
  quantityOnHand: 120,
  unitsPerDay: 4,
  signal: 'consider',
  confidence: 'high',
  missingData: [],
  ...over,
});

describe('<PriceMetricsCard> buy-timing banner (PM-263)', () => {
  it('leads with a stock-up recommendation on a price-driven buy_now', () => {
    render(
      <PriceMetricsCard
        now={NOW}
        metrics={metrics()}
        timing={timing({
          signal: 'buy_now',
          priceContext: { ...timing().priceContext!, label: 'GOOD', delta_pct: -0.14 },
        })}
      />,
    );
    expect(screen.getByText(/stock up/i)).toBeTruthy();
    expect(screen.getByText(/14% below/i)).toBeTruthy();
  });

  it('shows the urgent buy-now with days left when coverage is critical', () => {
    render(
      <PriceMetricsCard
        now={NOW}
        metrics={metrics()}
        timing={timing({ signal: 'buy_now', coverageDays: 2 })}
      />,
    );
    expect(screen.getByText(/buy now — about 2 days of stock left/i)).toBeTruthy();
  });

  it('recommends waiting on a high price, with confidence shown', () => {
    render(
      <PriceMetricsCard
        now={NOW}
        metrics={metrics()}
        timing={timing({
          signal: 'wait',
          confidence: 'medium',
          priceContext: { ...timing().priceContext!, label: 'BAD', delta_pct: 0.2 },
        })}
      />,
    );
    expect(screen.getByText(/wait if you can/i)).toBeTruthy();
    expect(screen.getByText(/medium confidence/i)).toBeTruthy();
  });

  it('renders no banner when timing is missing or has no signal', () => {
    render(
      <PriceMetricsCard
        now={NOW}
        metrics={metrics()}
        timing={timing({ signal: 'insufficient_data' })}
      />,
    );
    expect(screen.queryByText(/buy now|stock up|wait if you can|buy when you need it/i)).toBeNull();

    render(<PriceMetricsCard now={NOW} metrics={metrics()} />);
    expect(screen.queryByText(/buy now|stock up|wait if you can/i)).toBeNull();
  });

  it('surfaces the first missing-data note as fine print', () => {
    render(
      <PriceMetricsCard
        now={NOW}
        metrics={metrics()}
        timing={timing({
          signal: 'consider',
          missingData: ['no recent usage history, so days of coverage is unknown'],
        })}
      />,
    );
    expect(screen.getByText(/no recent usage history/i)).toBeTruthy();
  });
});

describe('<PriceMetricsCard> price date', () => {
  // The one price-date wording, as the phone and Deals say it — and a year-old
  // price never reads like a date this month.
  it('dates the current price the way every other surface does', () => {
    render(<PriceMetricsCard now={NOW} metrics={metrics()} />);
    expect(screen.getByText(/per unit, landed · Price from 3 days ago/)).toBeTruthy();
    expect(screen.queryByText(/seen/)).toBeNull();
  });

  it('gives an old price its year', () => {
    render(
      <PriceMetricsCard
        now={NOW}
        metrics={metrics({ currentObservedAt: '2025-07-20T00:00:00Z' })}
      />,
    );
    expect(screen.getByText(/Price from Jul 20, 2025/)).toBeTruthy();
  });
});

describe('<PriceMetricsCard> usual-price pill', () => {
  it('words the baseline with describeVsUsual, as the phone summary does', () => {
    render(<PriceMetricsCard now={NOW} metrics={metrics({ pctFromBaseline: -0.125 })} />);
    expect(screen.getByText('12.5% below usual')).toBeTruthy();
  });

  it('shows no pill without a baseline', () => {
    render(<PriceMetricsCard now={NOW} metrics={metrics({ pctFromBaseline: null })} />);
    expect(screen.queryByText(/usual/)).toBeNull();
  });
});
