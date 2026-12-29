import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

const { details, from, loadItems, undo } = vi.hoisted(() => ({
  details: vi.fn(),
  from: vi.fn(),
  loadItems: vi.fn(),
  undo: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({
  requireSession: () => Promise.resolve({ organizationId: 'org-1', role: 'owner' }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve({ from }) }));
vi.mock('@/lib/locations/load', () => ({ loadLocationItems: loadItems }));
vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadItemVerdicts: () => Promise.resolve(new Map()),
}));
vi.mock('@/lib/inventory/stock-discrepancies-load', () => ({
  loadStockDiscrepancies: () => Promise.resolve(new Map()),
}));
vi.mock('@/lib/locations/activity-load', () => ({
  loadRoomActivity: () => Promise.resolve({ entries: [], ok: true }),
}));
vi.mock('@/lib/locations/building-reads', () => ({ listBuildings: () => Promise.resolve([]) }));
vi.mock('../room-detail', () => ({
  RoomDetail: (props: unknown) => {
    details(props);
    return null;
  },
}));
vi.mock('@/components/inventory/undo-toast', () => ({
  UndoToast: (props: unknown) => {
    undo(props);
    return null;
  },
}));

import RoomPage from '../page';

const cameraRows = [
  {
    id: 'camera-network',
    created_at: '2026-07-01T00:00:00Z',
    status: 'paused',
    connection_type: 'rtsp',
  },
  {
    id: 'camera-webcam',
    created_at: '2026-07-02T00:00:00Z',
    status: 'active',
    connection_type: 'webcam',
  },
];
const calls: { table: string; filters: [string, unknown][] }[] = [];
let removedRows: { id: string }[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  removedRows = [];
  loadItems.mockResolvedValue({
    items: [],
    locations: [
      {
        id: 'room-1',
        name: 'Renamed pantry',
        buildingId: null,
        cameraIds: cameraRows.map((c) => c.id),
      },
    ],
  });
  from.mockImplementation((table: string) => {
    const call = { table, filters: [] as [string, unknown][] };
    calls.push(call);
    const query = {
      select: () => query,
      eq: (key: string, value: unknown) => {
        call.filters.push([key, value]);
        return query;
      },
      in: (key: string, value: unknown) => {
        call.filters.push([key, value]);
        return query;
      },
      not: (key: string, operator: string, value: unknown) => {
        if (table === 'inventory_items') call.filters.push([`${key} ${operator} not`, value]);
        return query;
      },
      gte: (key: string, value: unknown) => {
        call.filters.push([`${key} gte`, value]);
        return query;
      },
      order: () => query,
      limit: () => query,
      maybeSingle: () => Promise.resolve({ data: { snapshot_url: '/webcam.jpg' }, error: null }),
      then: (resolve: (result: unknown) => unknown) =>
        Promise.resolve({
          data: table === 'inventory_items' ? removedRows : cameraRows,
          error: null,
        }).then(resolve),
    };
    return query;
  });
});

describe('room camera loading', () => {
  it('offers undo only for still-removed rows in this room and organization', async () => {
    removedRows = [{ id: 'item-1' }];
    render(
      await RoomPage({
        params: Promise.resolve({ id: 'room-1' }),
        searchParams: Promise.resolve({
          undo: 'item-1,other-room-item',
          undoName: 'Gloves',
          cascaded: '2',
        }),
      }),
    );
    expect(calls.find((call) => call.table === 'inventory_items')?.filters).toEqual([
      ['id', ['item-1', 'other-room-item']],
      ['organization_id', 'org-1'],
      ['room_id', 'room-1'],
      ['removed_at is not', null],
    ]);
    expect(undo).toHaveBeenCalledWith({
      itemIds: ['item-1'],
      itemName: 'Gloves',
      cascadedRecsCount: 2,
    });
  });

  it('keeps an empty room open and does not show a stale undo', async () => {
    render(
      await RoomPage({
        params: Promise.resolve({ id: 'room-1' }),
        searchParams: Promise.resolve({ undo: 'restored-item' }),
      }),
    );
    const props = details.mock.calls[0]![0] as { items: unknown[]; room: { id: string } };
    expect(props.items).toEqual([]);
    expect(props.room.id).toBe('room-1');
    expect(undo).not.toHaveBeenCalled();
  });

  it('loads every assigned camera in the org and snapshots only for browser cameras', async () => {
    render(
      await RoomPage({
        params: Promise.resolve({ id: 'room-1' }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(calls).toEqual([
      {
        table: 'cameras',
        filters: [
          ['room_id', 'room-1'],
          ['organization_id', 'org-1'],
        ],
      },
      {
        table: 'camera_events',
        filters: [
          ['camera_id', 'camera-webcam'],
          ['organization_id', 'org-1'],
          // Inside retention only: the prune cron removes the picture, not the row.
          ['created_at gte', expect.any(String)],
        ],
      },
    ]);
    expect(details).toHaveBeenCalledWith(
      expect.objectContaining({
        cameras: [
          {
            id: 'camera-network',
            label: 'Renamed pantry 1',
            connectionType: 'rtsp',
            // Paused from the row itself, so a plain browser never shows it as held.
            paused: true,
            // No current clip OK on this network camera: its tile asks before resuming.
            clipConsentNeeded: true,
            snapshotUrl: null,
          },
          {
            id: 'camera-webcam',
            label: 'Renamed pantry 2',
            connectionType: 'webcam',
            paused: false,
            clipConsentNeeded: false,
            snapshotUrl: '/webcam.jpg',
          },
        ],
      }),
    );
  });
});
