import { spendReportFixture } from '@/tests/fixtures/spend-metrics';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { restockAccessMock, loadPlanMock, loadSpendMock, loadSupplierMock } = vi.hoisted(() => ({
  restockAccessMock: vi.fn(),
  loadPlanMock: vi.fn(),
  loadSpendMock: vi.fn(),
  loadSupplierMock: vi.fn(),
}));

vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: loadPlanMock }));

vi.mock('@/lib/buy/restock-preview-access', () => ({
  restockAccessForSession: restockAccessMock,
}));
vi.mock('@/lib/auth/session', () => ({
  requireSession: () => Promise.resolve({ organizationId: 'o1', userId: 'u1', role: 'owner' }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve({}) }));
vi.mock('@/lib/reports/detail-load', () => ({
  loadSupplierDetail: loadSupplierMock,
  loadSpendDetail: loadSpendMock,
}));
vi.mock('@/lib/recommendations/reads', () => ({
  listPastOrders: () =>
    Promise.resolve({
      count: 1,
      items: [
        {
          id: 'r1',
          inventory_item_id: 'i1',
          inventory_items: { display_name: 'Gloves', category: null },
          suggested_vendor: { name: 'Acme' },
          suggested_unit_price: 3,
          accepted_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          source_url: null,
        },
      ],
    }),
}));
vi.mock('@/lib/reports/realized-savings-load', () => ({
  loadRealizedSavings: () => Promise.resolve({ total: 0, byItem: [], monthly: [] }),
}));
vi.mock('@/lib/reports/realized-savings', () => ({
  toSavingsInput: () => ({ monthly: [] }),
}));
vi.mock('@/components/reports/report-detail-header', () => ({
  ReportDetailHeader: () => null,
}));
vi.mock('@/components/reports/donut', () => ({ Donut: () => null }));
vi.mock('@/components/reports/monthly-chart', () => ({ MonthlyChart: () => null }));

import SuppliersReportPage from '../suppliers/page';
import SavingsReportPage from '../savings/page';
import SpendReportPage from '../spend/page';

beforeEach(() => {
  vi.clearAllMocks();
  loadPlanMock.mockResolvedValue({ plan: 'pro' });
  loadSupplierMock.mockResolvedValue({ report: spendReportFixture(), swapsFound: 4 });
});

describe('Purchasing reports plan access', () => {
  it.each([() => SpendReportPage({}), SuppliersReportPage, SavingsReportPage])(
    'shows the upgrade and inventory-usage actions before loading a Starter report',
    async (page) => {
      loadPlanMock.mockResolvedValue({ plan: 'starter' });
      render(await page());
      expect(screen.getByRole('link', { name: 'View Pro plan' })).toHaveAttribute(
        'href',
        '/settings?tab=billing',
      );
      expect(screen.getByRole('link', { name: 'View inventory usage' })).toHaveAttribute(
        'href',
        '/reports/usage',
      );
      expect(loadSpendMock).not.toHaveBeenCalled();
      expect(loadSupplierMock).not.toHaveBeenCalled();
    },
  );
});

describe('Reports — links into the Restock board', () => {
  beforeEach(() => restockAccessMock.mockReset());

  it('still reports the cheaper-vendor count when gated, without inviting the click', async () => {
    restockAccessMock.mockResolvedValue(false);

    render(await SuppliersReportPage());

    // The finding is worth reporting either way; only the dead-end link goes.
    expect(screen.getByText(/Argus found 4 cheaper vendors/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /restock board/i })).toBeNull();
  });

  it('links to the board for an allowlisted session', async () => {
    restockAccessMock.mockResolvedValue(true);

    render(await SuppliersReportPage());

    expect(screen.getByRole('link', { name: /restock board/i }).getAttribute('href')).toBe('/buy');
  });

  it('withholds "All past orders" when gated but keeps the rows', async () => {
    restockAccessMock.mockResolvedValue(false);

    render(await SavingsReportPage());

    expect(screen.queryByRole('link', { name: /all past orders/i })).toBeNull();
    expect(screen.getByText('Recent vendor selections · purchase unverified')).toBeTruthy();
    expect(screen.getByText('Suggested price')).toBeTruthy();
    expect(screen.queryByText('Price paid')).toBeNull();
  });

  it('links to past orders for an allowlisted session', async () => {
    restockAccessMock.mockResolvedValue(true);

    render(await SavingsReportPage());

    expect(screen.getByRole('link', { name: /all past orders/i }).getAttribute('href')).toBe(
      '/buy?tab=past-orders',
    );
  });
});
