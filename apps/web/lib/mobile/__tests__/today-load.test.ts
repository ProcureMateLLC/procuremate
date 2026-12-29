import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadReorderBoard: vi.fn(),
  loadMobileLocations: vi.fn(),
  loadMobileRequestViewer: vi.fn(),
  loadWaitingRequestCount: vi.fn(),
  loadMobileReceivingCount: vi.fn(),
  loadRoomCountFreshness: vi.fn(),
}));

vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadReorderBoard: mocks.loadReorderBoard,
}));

vi.mock('@/lib/inventory/count-freshness-load', () => ({
  loadRoomCountFreshness: mocks.loadRoomCountFreshness,
}));

vi.mock('@/lib/mobile/locations-load', () => ({
  loadMobileLocations: mocks.loadMobileLocations,
}));

vi.mock('@/lib/mobile/requests-load', () => ({
  loadMobileRequestViewer: mocks.loadMobileRequestViewer,
}));

vi.mock('@/lib/requests/waiting-count-load', () => ({
  loadWaitingRequestCount: mocks.loadWaitingRequestCount,
}));

vi.mock('@/lib/mobile/receiving-load', () => ({
  loadMobileReceivingCount: mocks.loadMobileReceivingCount,
}));

import { loadMobileToday } from '../today-load';

const session = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter' as const,
  role: 'manager' as const,
};

const building = {
  id: 'building-1',
  name: 'Main',
  address: null,
  inventoryCount: 5,
  criticalCount: 1,
  moveCount: 1,
  lowCount: 1,
  attentionCount: 3,
  rooms: [
    {
      id: 'room-1',
      name: 'Stockroom',
      buildingId: 'building-1',
      reservedKind: null,
      canCapture: true,
      cameraLive: true,
      inventoryCount: 3,
      criticalCount: 1,
      moveCount: 1,
      lowCount: 1,
      attentionCount: 3,
    },
    {
      id: 'room-2',
      name: 'Closet',
      buildingId: 'building-1',
      reservedKind: null,
      canCapture: true,
      cameraLive: false,
      inventoryCount: 2,
      criticalCount: 0,
      moveCount: 0,
      lowCount: 0,
      attentionCount: 0,
    },
    {
      id: 'room-unassigned',
      name: 'Unassigned',
      buildingId: 'building-1',
      reservedKind: 'unassigned',
      canCapture: false,
      cameraLive: false,
      inventoryCount: 0,
      criticalCount: 0,
      moveCount: 0,
      lowCount: 0,
      attentionCount: 0,
    },
  ],
};

function countQuery(result: { count: number | null; error: null | { message: string } }) {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    not: vi.fn(),
    or: vi.fn(),
    gte: vi.fn(),
    order: vi.fn(),
    limit: vi.fn(),
    then: (resolve: (value: typeof result) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve({
        ...result,
        data: Array.from({ length: result.count ?? 0 }, () => ({
          summary: { contract: 'text-v1' },
          pending_deltas: [{ quantity: -1 }],
        })),
      }).then(resolve, reject),
  };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.or.mockReturnValue(query);
  query.not.mockReturnValue(query);
  query.gte.mockReturnValue(query);
  query.order.mockReturnValue(query);
  query.limit.mockReturnValue(query);
  return query;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadReorderBoard.mockResolvedValue({
    buys: [
      {
        productKey: 'gloves',
        productName: 'Gloves',
        buildingId: 'building-1',
        buildingName: 'Main',
        locOnhand: 0,
        locPar: 4,
        buyQty: 4,
        rooms: [],
        putaway: [],
        sources: [],
        coverableByMove: 0,
      },
    ],
    rebalances: [
      {
        productKey: 'soap',
        productName: 'Soap',
        buildingId: 'building-1',
        buildingName: 'Main',
        moves: [],
        rooms: [],
      },
    ],
  });
  mocks.loadMobileLocations.mockResolvedValue({ buildings: [building] });
  // Stockroom counted three days ago; the closet holds stock but has never
  // been counted (no key at all); Unassigned never counted either, but it is
  // reserved.
  mocks.loadRoomCountFreshness.mockResolvedValue({
    'room-1': {
      tier: 'fresh',
      label: 'Counted 3 days ago',
      sublabel: 'Last count matched',
      lastCountedAt: '2026-07-25T09:00:00.000Z',
      lastCountDrift: { differed: 0, lines: 3 },
    },
    'room-unassigned': {
      tier: 'never',
      label: 'Never counted',
      sublabel: null,
      lastCountedAt: null,
      lastCountDrift: null,
    },
  });
  mocks.loadWaitingRequestCount.mockResolvedValue(4);
  mocks.loadMobileRequestViewer.mockResolvedValue({
    userId: 'user-1',
    homeLocationId: 'building-1',
  });
  mocks.loadMobileReceivingCount.mockResolvedValue(72);
});

describe('loadMobileToday', () => {
  it('loads all landed action and room summaries', async () => {
    const camera = countQuery({ count: 2, error: null });
    const inference = countQuery({ count: 3, error: null });
    const sb = {
      from: vi.fn((table: string) => {
        if (table === 'camera_events') return camera;
        if (table === 'inference_results') return inference;
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const result = await loadMobileToday(sb as never, session, '2026-07-28T12:00:00.000Z');

    expect(result.cards.map(({ kind, count }) => ({ kind, count }))).toEqual([
      { kind: 'review', count: 5 },
      { kind: 'move', count: 1 },
      { kind: 'request', count: 4 },
      { kind: 'receiving', count: 72 },
      { kind: 'buy', count: 1 },
      // Only the closet: the stockroom is fresh and Unassigned is reserved.
      { kind: 'recount', count: 1 },
    ]);
    expect(result.rooms).toEqual([
      {
        id: 'room-1',
        name: 'Stockroom',
        buildingName: 'Main',
        criticalCount: 1,
        attentionCount: 3,
      },
      {
        id: 'room-2',
        name: 'Closet',
        buildingName: 'Main',
        criticalCount: 0,
        attentionCount: 0,
      },
      {
        id: 'room-unassigned',
        name: 'Unassigned',
        buildingName: 'Main',
        criticalCount: 0,
        attentionCount: 0,
      },
    ]);
    expect(mocks.loadReorderBoard).toHaveBeenCalledTimes(1);
    expect(mocks.loadMobileLocations).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.loadRoomCountFreshness).toHaveBeenCalledTimes(1);
    expect(mocks.loadRoomCountFreshness).toHaveBeenCalledWith(
      sb,
      'org-1',
      '2026-07-28T12:00:00.000Z',
    );
    expect(mocks.loadWaitingRequestCount).toHaveBeenCalledWith(sb, 'org-1', {
      userId: 'user-1',
      homeLocationId: 'building-1',
    });
    expect(mocks.loadMobileReceivingCount).toHaveBeenCalledWith(sb, 'org-1');
  });

  it('keeps Today calm when every countable room was counted recently', async () => {
    mocks.loadRoomCountFreshness.mockResolvedValue({
      'room-1': {
        tier: 'aging',
        label: 'Counted 2 weeks ago',
        sublabel: 'Last count matched',
        lastCountedAt: '2026-07-14T09:00:00.000Z',
        lastCountDrift: { differed: 0, lines: 3 },
      },
      'room-2': {
        tier: 'fresh',
        label: 'Counted today',
        sublabel: 'Last count found 1 difference',
        lastCountedAt: '2026-07-28T09:00:00.000Z',
        lastCountDrift: { differed: 1, lines: 1 },
      },
    });
    const sb = {
      from: vi.fn((table: string) => {
        if (table === 'camera_events') return countQuery({ count: 0, error: null });
        if (table === 'inference_results') return countQuery({ count: 0, error: null });
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const result = await loadMobileToday(sb as never, session, '2026-07-28T12:00:00.000Z');

    expect(result.cards.map((card) => card.kind)).not.toContain('recount');
  });

  it('never asks for a count in a room with nothing stocked, even one never counted', async () => {
    mocks.loadMobileLocations.mockResolvedValueOnce({
      buildings: [
        {
          ...building,
          inventoryCount: 3,
          rooms: building.rooms.map((room) =>
            room.id === 'room-2' ? { ...room, inventoryCount: 0 } : room,
          ),
        },
      ],
    });
    const sb = {
      from: vi.fn((table: string) => {
        if (table === 'camera_events') return countQuery({ count: 0, error: null });
        if (table === 'inference_results') return countQuery({ count: 0, error: null });
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const result = await loadMobileToday(sb as never, session, '2026-07-28T12:00:00.000Z');

    // The closet is still never counted, but with nothing on its shelves there
    // is nothing to count — Today stays calm about it.
    expect(result.cards.map((card) => card.kind)).not.toContain('recount');
  });

  it('fails Home rather than pretending no room needs a count when the freshness read is unavailable', async () => {
    mocks.loadRoomCountFreshness.mockRejectedValueOnce(new Error('freshness unavailable'));
    const sb = {
      from: vi.fn((table: string) => {
        if (table === 'camera_events') return countQuery({ count: 0, error: null });
        if (table === 'inference_results') return countQuery({ count: 0, error: null });
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    await expect(loadMobileToday(sb as never, session, '2026-07-28T12:00:00.000Z')).rejects.toThrow(
      'freshness unavailable',
    );
  });

  it('fails Home rather than silently hiding Receiving work when its source is unavailable', async () => {
    mocks.loadMobileReceivingCount.mockRejectedValueOnce(new Error('receiving unavailable'));
    const camera = countQuery({ count: 0, error: null });
    const inference = countQuery({ count: 0, error: null });
    const sb = {
      from: vi.fn((table: string) => {
        if (table === 'camera_events') return camera;
        if (table === 'inference_results') return inference;
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    await expect(loadMobileToday(sb as never, session, '2026-07-28T12:00:00.000Z')).rejects.toThrow(
      'receiving unavailable',
    );
    expect(mocks.loadMobileReceivingCount).toHaveBeenCalledWith(sb, 'org-1');
  });
});
