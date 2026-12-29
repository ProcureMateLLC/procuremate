import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spendMetricFixture, spendFactFixture } from '@/tests/fixtures/spend-metrics';
import { SpendExplorer, SpendFacts } from '../spend-explorer';
import { SpendFilters } from '../spend-filters';
import { PurchasingSummary } from '../purchasing-summary';
import { spendScopeFromSearch } from '@/lib/reports/spend-scope';
import type { SpendExplorerData } from '@/lib/reports/spend-explorer-load';

function nativeReport(): SpendExplorerData {
  const current = spendMetricFixture(undefined, [spendFactFixture()]);
  return {
    scope: current.request,
    current,
    cash: spendMetricFixture({ ...current.request, dateBasis: 'payment_settlement_at' }),
    commitments: spendMetricFixture({ ...current.request, dateBasis: 'commitment_at' }),
    canReview: true,
    pending: { status: 'available', count: 0, amounts: [], unknown: 0 },
    options: { products: [], suppliers: [], buyers: [] },
  };
}
afterEach(() => vi.unstubAllGlobals());
describe('approved spend explorer', () => {
  it('shows captured purchases and the supplier without treating an invoice as payment evidence', () => {
    const data = nativeReport();
    render(<SpendExplorer data={data} />);
    const purchases = within(screen.getByRole('region', { name: 'Captured spend in this scope' }));
    expect(purchases.getByText('USD 400.00')).toBeVisible();
    expect(screen.getByText('Supplier: Medline')).toBeInTheDocument();
    const payments = within(screen.getByRole('region', { name: /Recorded payments less refunds/ }));
    expect(payments.getByText(/Payment status unknown/)).toBeVisible();
    expect(payments.queryByText('USD 0.00')).toBeNull();
    expect(screen.getByText(/not all company spending/)).toBeVisible();
  });
  it('distinguishes absent or restricted payment evidence from an evidenced net zero', () => {
    const data = nativeReport();
    const { rerender } = render(<PurchasingSummary state={{ status: 'ready', ...data }} />);
    expect(screen.getByRole('heading', { name: 'Captured spend' })).toBeVisible();
    expect(screen.getByText(/Payment status unknown/)).toBeVisible();
    data.cash.coverage.excludedFactCount = 1;
    rerender(<PurchasingSummary state={{ status: 'ready', ...data }} />);
    expect(screen.getByText(/Payment evidence is restricted/)).toBeVisible();
    data.cash = spendMetricFixture(data.cash.request, [
      spendFactFixture({ measureKind: 'cash_settlement', amountMinor: '40000' }),
      spendFactFixture({
        id: '10000000-0000-4000-8000-000000000002',
        measureKind: 'cash_refund',
        amountMinor: '-40000',
      }),
    ]);
    rerender(<PurchasingSummary state={{ status: 'ready', ...data }} />);
    expect(screen.getByText('USD 0.00')).toBeVisible();
    expect(screen.queryByText(/Payment status unknown/)).toBeNull();
    expect(screen.getByText(/does not prove that a particular purchase is paid/)).toBeVisible();
  });
  it('retains filters in CSV/product navigation and does not hide unallocated purchases', () => {
    const scope = spendScopeFromSearch({
      period: 'custom',
      start: '2026-09-01',
      end: '2026-09-30',
      supplier: 'Acme',
      buyer: 'team',
    });
    const metrics = spendMetricFixture(scope, [spendFactFixture()]);
    render(<SpendFacts metrics={metrics} canReview={false} />);
    expect(screen.getByText(/This expense stays in the total/)).toBeInTheDocument();
    const link = screen.getByRole<HTMLAnchorElement>('link', {
      name: 'Download purchases (CSV)',
    });
    expect(JSON.parse(new URL(link.href).searchParams.get('request')!)).toEqual(scope);
    expect(
      screen.queryByRole('button', { name: 'Review unallocated evidence' }),
    ).not.toBeInTheDocument();
  });
  it('loads all pages once and holds a changed snapshot for reload', async () => {
    const first = spendFactFixture(),
      second = spendFactFixture({ id: '10000000-0000-4000-8000-000000000009' });
    const metrics = spendMetricFixture(undefined, [first, second]);
    metrics.facts = [first];
    metrics.next = 'a'.repeat(64) + ':' + first.id;
    const page = { ...metrics, facts: [second], next: null };
    const fetch = vi
      .fn()
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true, data: page }) });
    vi.stubGlobal('fetch', fetch);
    render(<SpendFacts metrics={metrics} canReview={false} />);
    fireEvent.click(screen.getByText('Contributing purchase facts (2)'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more facts' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Showing 2 of 2'));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Load more facts' })).toBeNull();
  });
  it('never appends a stale page or repeats a page after conflict', async () => {
    const fact = spendFactFixture();
    const metrics = spendMetricFixture(undefined, [fact]);
    metrics.next = 'a'.repeat(64) + ':' + fact.id;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        json: () =>
          Promise.resolve({
            ok: false,
            error: { code: 'snapshot_changed', message: 'Spend changed. Reload.' },
          }),
      }),
    );
    render(<SpendFacts metrics={metrics} canReview={false} />);
    fireEvent.click(screen.getByText('Contributing purchase facts (1)'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more facts' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Spend changed');
    expect(screen.getByRole('link', { name: 'Reload report' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Showing 1 of 1');
  });
  it('uses labeled native controls with explicit unknown buyer and custom dates', () => {
    const scope = spendScopeFromSearch({ buyer: 'team' });
    render(
      <SpendFilters
        scope={scope}
        options={{ products: [], buyers: [], suppliers: [] }}
        custom={false}
      />,
    );
    expect(screen.getByLabelText('Buyer')).toHaveValue('team');
    expect(screen.getByLabelText('Exact product', { exact: true })).toHaveValue('');
    expect(screen.getAllByRole('option', { name: 'Everyone' })).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'custom' } });
    expect(screen.getByLabelText('From')).toHaveValue(scope.start);
    expect(screen.getByRole('button', { name: 'Apply filters' })).toBeInTheDocument();
  });
  it('qualifies unavailable/Starter summaries and never turns overlap into one total', () => {
    const { rerender } = render(<PurchasingSummary state={{ status: 'unavailable' }} />);
    expect(screen.getByRole('status')).toHaveTextContent('could not be loaded');
    expect(screen.queryByText('USD 0.00')).toBeNull();
    rerender(<PurchasingSummary state={{ status: 'upgrade', canManage: false }} />);
    expect(screen.getByText(/Ask an owner or manager about Pro/)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
