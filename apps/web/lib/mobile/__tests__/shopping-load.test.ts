import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuyCard } from '@/lib/buy/board';
import type { PastOrderRow } from '@/lib/recommendations/reads';

const mocks = vi.hoisted(() => ({
  loadBuyInputs: vi.fn(),
  loadDealsBoard: vi.fn(),
  loadBuyAgain: vi.fn(),
}));

vi.mock('../buy-inputs-load', () => ({ loadBuyInputs: mocks.loadBuyInputs }));
vi.mock('@/lib/buy/deals-load', () => ({ loadDealsBoard: mocks.loadDealsBoard }));

vi.mock('@/lib/buy/buy-again-load', () => ({ loadBuyAgain: mocks.loadBuyAgain }));
import { loadMobileShopping } from '../shopping-load';

const sb = { from: vi.fn() };
const NOW = new Date('2026-09-23T12:00:00.000Z');

const card: BuyCard = {
  state: 'none',
  canonicalKey: 'canon-1',
  itemId: 'item-1',
  displayName: 'Gloves',
  category: null,
  locationCount: 1,
  urgency: 'low',
  estAnnualSavings: null,
  recId: null,
  rec: null,
  found: null,
};

const order: PastOrderRow = {
  id: 'rec-1',
  inventory_item_id: 'item-1',
  status: 'received',
  accepted_at: '2026-03-14T10:00:00.000Z',
  updated_at: '2026-03-20T10:00:00.000Z',
  source_url: 'https://www.amazon.com/dp/B000000001',
  current_unit_price: 0.2,
  suggested_unit_price: 0.18,
  est_annual_savings: null,
  expected_qty: 200,
  received_qty: 200,
  inventory_items: { display_name: 'Gloves', category: null },
  suggested_vendor: { name: 'Amazon', website: 'amazon.com' },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadBuyInputs.mockResolvedValue({
    buyBoard: { cards: [card], recsById: new Map() },
    reorder: { buys: [], rebalances: [] },
    pastOrders: { items: [order], count: 1 },
  });
  mocks.loadDealsBoard.mockResolvedValue({ groups: [], count: 0 });
  mocks.loadBuyAgain.mockResolvedValue([
    {
      inventoryItemId: 'item-1',
      displayName: 'Gloves',
      vendorName: 'Amazon',
      unitPrice: 0.18,
      scope: 'team',
      timesOrdered: 1,
      lastOrderedAt: '2026-03-14',
      intervalDays: null,
      qualification: 'Usual purchase; check current need',
      hidden: false,
    },
  ]);
});

describe('loadMobileShopping', () => {
  it('builds Deals from the Buy page’s own feed, dated by the request clock', async () => {
    await loadMobileShopping(sb as never, 'org-1', NOW);

    expect(mocks.loadBuyInputs).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.loadDealsBoard).toHaveBeenCalledWith(
      sb,
      'org-1',
      [expect.objectContaining({ card })],
      '2026-09-23T12:00:00.000Z',
    );
  });

  it('loads verified profiles independently of the truncated recommendation list', async () => {
    const shopping = await loadMobileShopping(sb as never, 'org-1', NOW);

    expect(mocks.loadBuyAgain).toHaveBeenCalledExactlyOnceWith(sb, 'org-1', NOW);
    expect(shopping).toEqual({
      buyAgain: [
        {
          inventoryItemId: 'item-1',
          productName: 'Gloves',
          vendorName: 'Amazon',
          reason:
            'Team verified purchases: 1 · last 2026-03-14 · Usual purchase; check current need',
          unitPrice: 0.18,
        },
      ],
      deals: [],
    });
  });

  it('fails when the deals read fails', async () => {
    mocks.loadDealsBoard.mockRejectedValue(new Error('prices unavailable'));
    await expect(loadMobileShopping(sb as never, 'org-1', NOW)).rejects.toThrow(
      'prices unavailable',
    );
  });
});
