import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  buildMobileActions: vi.fn(),
  getOptimizationMode: vi.fn(),
  getGrantedCapabilities: vi.fn(),
  listPastOrders: vi.fn(),
  loadBuyBoard: vi.fn(),
  loadOrderExecutions: vi.fn(),
  loadReorderBoard: vi.fn(),
}));

vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadReorderBoard: mocks.loadReorderBoard,
}));
vi.mock('@/lib/buy/board-load', () => ({
  loadBuyBoard: mocks.loadBuyBoard,
}));
vi.mock('@/lib/buy/order-execution-load', () => ({
  loadOrderExecutions: mocks.loadOrderExecutions,
}));
vi.mock('@/lib/chat/capabilities', () => ({
  getGrantedCapabilities: mocks.getGrantedCapabilities,
}));
vi.mock('@/lib/recommendations/reads', () => ({
  getOptimizationMode: mocks.getOptimizationMode,
  listPastOrders: mocks.listPastOrders,
}));
vi.mock('../actions', () => ({
  buildMobileActions: mocks.buildMobileActions,
}));

import { loadMobileActions } from '../actions-load';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getOptimizationMode.mockResolvedValue('smart');
  mocks.loadReorderBoard.mockResolvedValue({ buys: [], rebalances: [] });
  mocks.getGrantedCapabilities.mockResolvedValue([
    'recommendation.act',
    'recommendation.lifecycle',
  ]);
  mocks.loadBuyBoard.mockResolvedValue({
    cards: [],
    recsById: new Map(),
    totalSavings: 0,
    criticalCount: 0,
  });
  mocks.listPastOrders.mockResolvedValue({ items: [], count: 0 });
  mocks.loadOrderExecutions.mockResolvedValue(new Map());
  mocks.buildMobileActions.mockReturnValue({ buys: [], moves: [], orders: [] });
});

describe('loadMobileActions', () => {
  it('composes the existing Buy, reorder, and past-order sources for the active organization', async () => {
    const sb = { from: vi.fn() };

    await expect(loadMobileActions(sb as never, 'org-1', 'user-1', 'manager')).resolves.toEqual({
      buys: [],
      moves: [],
      orders: [],
    });
    expect(mocks.getOptimizationMode).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.loadBuyBoard).toHaveBeenCalledWith(sb, 'org-1', 'smart');
    expect(mocks.loadReorderBoard).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.listPastOrders).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.getGrantedCapabilities).toHaveBeenCalledWith(sb, 'user-1');
    expect(mocks.loadOrderExecutions).not.toHaveBeenCalled();
    expect(mocks.buildMobileActions).toHaveBeenCalledWith({
      buyBoard: {
        cards: [],
        recsById: new Map(),
        totalSavings: 0,
        criticalCount: 0,
      },
      reorder: { buys: [], rebalances: [] },
      orders: [],
      authorization: {
        canDecideRecommendations: true,
        canManageOrderLifecycle: true,
      },
      providerOrderedRecommendationIds: new Set(),
    });
  });

  it('hides manual purchase actions for recommendations already owned by provider execution', async () => {
    const sb = { from: vi.fn() };
    mocks.listPastOrders.mockResolvedValue({
      count: 2,
      items: [{ id: 'rec-manual' }, { id: 'rec-provider' }],
    });
    mocks.loadOrderExecutions.mockResolvedValue(
      new Map([['rec-provider', { status: 'submitted' }]]),
    );

    await loadMobileActions(sb as never, 'org-1', 'user-1', 'manager');

    expect(mocks.loadOrderExecutions).toHaveBeenCalledWith(sb, 'org-1', [
      'rec-manual',
      'rec-provider',
    ]);
    expect(mocks.buildMobileActions).toHaveBeenCalledWith(
      expect.objectContaining({
        providerOrderedRecommendationIds: new Set(['rec-provider']),
      }),
    );
  });

  it('fails closed for staff even when the capability table still grants the action', async () => {
    const sb = { from: vi.fn() };
    mocks.getGrantedCapabilities.mockResolvedValue(['recommendation.act']);

    await loadMobileActions(sb as never, 'org-1', 'staff-1', 'staff');

    expect(mocks.buildMobileActions).toHaveBeenCalledWith(
      expect.objectContaining({
        authorization: {
          canDecideRecommendations: false,
          canManageOrderLifecycle: false,
        },
      }),
    );
  });

  it('does not advertise purchase lifecycle actions without the lifecycle grant', async () => {
    const sb = { from: vi.fn() };
    mocks.getGrantedCapabilities.mockResolvedValue(['recommendation.act']);

    await loadMobileActions(sb as never, 'org-1', 'user-1', 'manager');

    expect(mocks.buildMobileActions).toHaveBeenCalledWith(
      expect.objectContaining({
        authorization: {
          canDecideRecommendations: true,
          canManageOrderLifecycle: false,
        },
      }),
    );
  });
});
