import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getOptimizationMode: vi.fn(),
  listPastOrders: vi.fn(),
  loadBuyBoard: vi.fn(),
  loadReorderBoard: vi.fn(),
}));

vi.mock('@/lib/buy/board-load', () => ({ loadBuyBoard: mocks.loadBuyBoard }));
vi.mock('@/lib/buy/reorder-board-load', () => ({ loadReorderBoard: mocks.loadReorderBoard }));
vi.mock('@/lib/recommendations/reads', () => ({
  getOptimizationMode: mocks.getOptimizationMode,
  listPastOrders: mocks.listPastOrders,
}));

import { loadBuyInputs } from '../buy-inputs-load';

const sb = { from: vi.fn() };
const buyBoard = { cards: [], recsById: new Map() };
const reorder = { buys: [], rebalances: [] };
const pastOrders = { items: [], count: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getOptimizationMode.mockResolvedValue('smart');
  mocks.loadBuyBoard.mockResolvedValue(buyBoard);
  mocks.loadReorderBoard.mockResolvedValue(reorder);
  mocks.listPastOrders.mockResolvedValue(pastOrders);
});

describe('loadBuyInputs', () => {
  it('reads the Buy board in the workspace’s mode, the reorder board and past orders', async () => {
    await expect(loadBuyInputs(sb as never, 'org-1')).resolves.toEqual({
      buyBoard,
      reorder,
      pastOrders,
    });
    expect(mocks.getOptimizationMode).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.loadBuyBoard).toHaveBeenCalledWith(sb, 'org-1', 'smart');
    expect(mocks.loadReorderBoard).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.listPastOrders).toHaveBeenCalledWith(sb, 'org-1');
  });

  it('fails when any read fails, rather than answering with a partial board', async () => {
    mocks.listPastOrders.mockRejectedValue(new Error('orders unavailable'));
    await expect(loadBuyInputs(sb as never, 'org-1')).rejects.toThrow('orders unavailable');
  });
});
