import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const { shop, autoScan } = vi.hoisted(() => ({ shop: vi.fn(), autoScan: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: () => Promise.resolve({ organizationId: 'org-1', role: 'owner' }),
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  restockAccessForSession: () => Promise.resolve(true),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      from: () => ({
        select: () => ({ eq: () => ({ is: () => Promise.resolve({ count: 0, error: null }) }) }),
      }),
    }),
}));
vi.mock('@/lib/recommendations/reads', () => ({
  getOptimizationMode: () => Promise.resolve('smart'),
  getLastScannedAt: () => Promise.resolve(null),
  getLastScanAnsweredAt: () => Promise.resolve(null),
  listPastOrders: () => Promise.resolve({ items: [], count: 0 }),
}));
vi.mock('@/lib/buy/board-load', () => ({
  loadBuyBoard: () => Promise.resolve({ cards: [], recsById: new Map() }),
}));
vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadProductRoomRecords: () => Promise.resolve([]),
}));
vi.mock('@/lib/buy/shop-extras-load', () => ({ loadShopExtras: () => Promise.resolve(new Map()) }));
vi.mock('@/lib/buy/deals-load', () => ({
  loadDealsBoard: () => Promise.resolve({ groups: [], count: 0 }),
}));
vi.mock('@/lib/buy-agent/reorder-by-load', () => ({
  loadReorderByPlans: () => Promise.resolve(new Map()),
}));
vi.mock('@/lib/ordering/orders-load', () => ({ loadOpenOrders: () => Promise.resolve([]) }));
vi.mock('@/lib/ordering/config', () => ({
  orderingEnabled: () => false,
  isZincTestMode: () => false,
}));
vi.mock('@/lib/reports/spend-explorer-load', () => ({
  loadPurchasingSummary: () => Promise.resolve({ status: 'unavailable' }),
}));
vi.mock('@/components/buy/auto-scan-trigger', () => ({ AutoScanTrigger: autoScan }));
vi.mock('@/components/buy/restock-shop', () => ({ RestockShop: shop }));

import BuyPage from '../page';

describe('empty workspace shopping', () => {
  it.each([{}, { q: 'gloves' }, { cart: 'saved-item' }])(
    'opens search and the saved cart for %j without running inventory research',
    async (params) => {
      shop.mockClear().mockImplementation(() => <div>Shopping surface</div>);
      autoScan.mockClear().mockReturnValue(null);
      render(await BuyPage({ searchParams: Promise.resolve(params) }));
      expect(screen.getByText('Shopping surface')).toBeInTheDocument();
      expect(screen.queryByText('Add inventory to get started')).toBeNull();
      expect(shop.mock.calls[0]?.[0]).toMatchObject({
        cards: [],
        hasInventory: false,
        canSearchStores: true,
        orderingEnabled: false,
      });
      expect(shop.mock.calls[0]?.[0]).toHaveProperty(
        'purchasingSummary.props.state.status',
        'unavailable',
      );
      expect(autoScan.mock.calls[0]?.[0]).toMatchObject({ shouldAutoScan: false });
    },
  );
});
