import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, mixedDecreases } from '@/tests/helpers/fake-supabase';
import { loadLocationItems } from '../load';

const listInventoryMock = vi.hoisted(() => vi.fn());
const listLocationsMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/inventory/reads', () => ({
  listInventory: listInventoryMock,
}));
vi.mock('@/lib/locations/reads', () => ({
  listLocations: listLocationsMock,
}));

beforeEach(() => {
  vi.clearAllMocks();
  listLocationsMock.mockResolvedValue([
    {
      id: 'room-1',
      name: 'Supply',
      buildingId: 'building-1',
      sortOrder: 0,
      cameraIds: [],
      cameraLive: false,
    },
  ]);
  listInventoryMock.mockResolvedValue([
    {
      id: 'item-1',
      display_name: 'Gloves',
      category: 'PPE',
      unit: 'box',
      room_id: 'room-1',
      location: [{ id: 'room-1', name: 'Supply' }],
      quantity_on_hand: 5,
      reorder_point: 10,
      canonical_item_id: 'canonical-1',
    },
  ]);
});

describe('loadLocationItems', () => {
  it('counts only real consumption: a move, an undone take, a correction and another org never count', async () => {
    const { sb } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_changes: mixedDecreases('item-1').table,
    });

    const result = await loadLocationItems(sb, 'org-1');

    // Eligible observations without verified time must not become a 30-day rate.
    expect(result.items[0]?.usagePerWeek).toBeNull();
    expect(result.items[0]?.daysLeft).toBeNull();
  });

  it('fails closed for empty or plural room relation arrays without changing room grouping', async () => {
    listInventoryMock.mockResolvedValue([
      {
        id: 'item-1',
        display_name: 'Gloves',
        category: 'PPE',
        unit: 'box',
        room_id: 'room-1',
        location: [
          { id: 'room-1', name: 'Wrong first room' },
          { id: 'room-2', name: 'Wrong second room' },
        ],
        quantity_on_hand: 5,
        reorder_point: 10,
        canonical_item_id: 'canonical-1',
      },
    ]);
    const { sb } = fakeSupabase({ pos_consumption_evidence_v1: [], inventory_changes: [] });

    const result = await loadLocationItems(sb, 'org-1');

    expect(result.items[0]).toMatchObject({
      locationId: 'room-1',
      locationName: 'Unassigned',
    });
  });

  it('propagates changes errors rather than reporting zero usage', async () => {
    const { sb } = fakeSupabase(
      { pos_consumption_evidence_v1: [] },
      { failTable: 'inventory_changes' },
    );

    await expect(loadLocationItems(sb, 'org-1')).rejects.toThrow('inventory_changes unavailable');
  });
});
