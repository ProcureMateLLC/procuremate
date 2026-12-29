import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadMobileLocations: vi.fn(),
  loadRoomCountFreshness: vi.fn(),
}));

vi.mock('@/lib/mobile/locations-load', () => ({
  loadMobileLocations: mocks.loadMobileLocations,
}));
vi.mock('@/lib/inventory/count-freshness-load', () => ({
  loadRoomCountFreshness: mocks.loadRoomCountFreshness,
}));

import { loadMobileRecountPlan } from '../recount-load';

const NOW = '2026-09-02T12:00:00.000Z';
const sb = { from: vi.fn() };

const baseRoom = {
  buildingId: 'building-1',
  canCapture: true,
  cameraLive: false,
  criticalCount: 0,
  moveCount: 0,
  lowCount: 0,
  attentionCount: 0,
};

const neverCounted = {
  tier: 'never',
  label: 'Never counted',
  sublabel: null,
  lastCountedAt: null,
  lastCountDrift: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadMobileLocations.mockResolvedValue({
    buildings: [
      {
        id: 'building-1',
        name: 'Main',
        address: null,
        inventoryCount: 9,
        criticalCount: 0,
        moveCount: 0,
        lowCount: 0,
        attentionCount: 0,
        rooms: [
          { ...baseRoom, id: 'supply', name: 'Supply', reservedKind: null, inventoryCount: 7 },
          { ...baseRoom, id: 'closet', name: 'Closet', reservedKind: null, inventoryCount: 2 },
          {
            ...baseRoom,
            id: 'unassigned',
            name: 'Unassigned',
            reservedKind: 'unassigned',
            canCapture: false,
            inventoryCount: 0,
          },
        ],
      },
    ],
  });
  mocks.loadRoomCountFreshness.mockResolvedValue({
    supply: {
      tier: 'fresh',
      label: 'Counted 3 days ago',
      sublabel: 'Last count matched',
      lastCountedAt: '2026-08-30T09:00:00.000Z',
      lastCountDrift: { differed: 0, lines: 4 },
    },
    closet: neverCounted,
    unassigned: neverCounted,
  });
});

describe('loadMobileRecountPlan', () => {
  it('reads the room list and the freshness once each for the org, then builds the plan', async () => {
    const plan = await loadMobileRecountPlan(sb as never, 'org-1', NOW);

    expect(mocks.loadMobileLocations).toHaveBeenCalledTimes(1);
    expect(mocks.loadMobileLocations).toHaveBeenCalledWith(sb, 'org-1');
    expect(mocks.loadRoomCountFreshness).toHaveBeenCalledTimes(1);
    expect(mocks.loadRoomCountFreshness).toHaveBeenCalledWith(sb, 'org-1', NOW);
    expect(plan).toEqual({
      generatedAt: NOW,
      rooms: [
        {
          id: 'closet',
          name: 'Closet',
          buildingName: 'Main',
          itemCount: 2,
          lastCountedAt: null,
          freshness: { tier: 'never', label: 'Never counted', sublabel: null },
          suggested: true,
        },
        {
          id: 'supply',
          name: 'Supply',
          buildingName: 'Main',
          itemCount: 7,
          lastCountedAt: '2026-08-30T09:00:00.000Z',
          freshness: { tier: 'fresh', label: 'Counted 3 days ago', sublabel: 'Last count matched' },
          suggested: false,
        },
      ],
    });
  });

  it('surfaces a failed freshness read instead of a plan that pretends every room is new', async () => {
    mocks.loadRoomCountFreshness.mockRejectedValueOnce(new Error('freshness unavailable'));

    await expect(loadMobileRecountPlan(sb as never, 'org-1', NOW)).rejects.toThrow(
      'freshness unavailable',
    );
  });
});
