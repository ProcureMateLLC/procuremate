import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ loadProductRoomRecords: vi.fn() }));

vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadProductRoomRecords: mocks.loadProductRoomRecords,
}));

import { loadHubRun } from '../hub-run-load';

beforeEach(() => {
  mocks.loadProductRoomRecords.mockReset();
});

it('keeps open requests visible with zero coverage when no stocked hub exists', async () => {
  mocks.loadProductRoomRecords.mockResolvedValue([]);
  const requests = query({
    data: [
      {
        id: 'request-1',
        canonical_item_id: null,
        display_name: 'New item',
        quantity: 3,
        requested_by_name: 'Alex Stone',
        room_id: 'room-1',
        status: 'requested',
        created_at: '2026-07-31T12:00:00.000Z',
      },
    ],
    error: null,
  });
  const rooms = query({
    data: [
      {
        id: 'room-1',
        name: 'Pantry',
        location_id: 'building-1',
        locations: { name: 'Harbor' },
      },
    ],
    error: null,
  });
  const sb = { from: vi.fn((table: string) => (table === 'stock_requests' ? requests : rooms)) };

  const result = await loadHubRun(sb as never, 'org-1', {
    userId: 'user-1',
    homeLocationId: null,
  });

  expect(result.hubRoomId).toBeNull();
  expect(result.groups[0]?.lines[0]).toMatchObject({
    requestId: 'request-1',
    productName: 'New item',
    requestedQuantity: 3,
    hubAvailable: 0,
    shortfall: 3,
    approvable: false,
  });
});

it('covers a request only from stock in its authoritative fulfilling building', async () => {
  mocks.loadProductRoomRecords.mockResolvedValue([
    {
      productKey: 'soap',
      productName: 'Soap',
      itemId: 'item-small',
      parExplicit: false,
      buildingId: 'building-1',
      buildingName: 'Harbor',
      roomId: 'hub-1',
      roomName: 'Harbor stockroom',
      onhand: 2,
      par: 0,
    },
    {
      productKey: 'soap',
      productName: 'Soap',
      itemId: 'item-large',
      parExplicit: false,
      buildingId: 'building-2',
      buildingName: 'North',
      roomId: 'hub-2',
      roomName: 'North stockroom',
      onhand: 100,
      par: 0,
    },
  ]);
  const requests = query({
    data: [
      {
        id: 'request-1',
        canonical_item_id: 'soap',
        display_name: 'Soap',
        quantity: 4,
        requested_by_name: 'Alex Stone',
        room_id: 'room-1',
        status: 'requested',
        created_at: '2026-07-31T12:00:00.000Z',
        fulfilling_location_id: 'building-1',
      },
    ],
    error: null,
  });
  const rooms = query({
    data: [
      {
        id: 'room-1',
        name: 'Pantry',
        location_id: 'building-1',
        locations: { name: 'Harbor' },
      },
    ],
    error: null,
  });
  const sb = { from: vi.fn((table: string) => (table === 'stock_requests' ? requests : rooms)) };

  const result = await loadHubRun(sb as never, 'org-1');

  expect(result.hubRoomId).toBe('hub-2');
  expect(result.groups[0]?.lines[0]).toMatchObject({
    requestId: 'request-1',
    fromItemId: null,
    hubAvailable: 2,
    shortfall: 2,
    approvable: false,
  });
});

function query(result: { data: unknown[]; error: null }) {
  const builder = {
    select: vi.fn(),
    eq: vi.fn(),
    in: vi.fn(),
    or: vi.fn(),
    then: (resolve: (value: typeof result) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject),
  };
  builder.select.mockReturnValue(builder);
  builder.eq.mockReturnValue(builder);
  builder.in.mockReturnValue(builder);
  builder.or.mockReturnValue(builder);
  return builder;
}
