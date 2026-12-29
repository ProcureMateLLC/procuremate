import { describe, expect, it } from 'vitest';
import { buildMobileLocations } from '../locations';

describe('buildMobileLocations', () => {
  it('derives room and building counts from verdict-aware location rollups', () => {
    const result = buildMobileLocations({
      buildings: [
        {
          id: 'building-1',
          name: 'Main',
          address: '123 Main Street',
          sortOrder: 0,
          roomCount: 2,
        },
      ],
      locations: [
        {
          id: 'room-1',
          name: 'Supply',
          buildingId: 'building-1',
          sortOrder: 0,
          cameraIds: ['camera-1'],
          cameraLive: true,
          cameraLastSeenAt: '2026-08-17T12:00:00.000Z',
        },
        {
          id: 'room-2',
          name: 'Receiving',
          buildingId: 'building-1',
          sortOrder: 1,
          cameraIds: [],
          cameraLive: false,
          cameraLastSeenAt: null,
        },
      ],
      rollups: [
        {
          locationId: 'room-1',
          name: 'Supply',
          cameraLive: true,
          itemCount: 4,
          belowParCount: 3,
          criticalCount: 1,
          moveCount: 1,
          lowCount: 1,
          parSet: 4,
          parTotal: 4,
          worst: 'critical',
        },
        {
          locationId: 'room-2',
          name: 'Receiving',
          cameraLive: false,
          itemCount: 2,
          belowParCount: 0,
          criticalCount: 0,
          moveCount: 0,
          lowCount: 0,
          parSet: 2,
          parTotal: 2,
          worst: 'none',
        },
      ],
    });

    expect(result).toEqual({
      buildings: [
        {
          id: 'building-1',
          name: 'Main',
          address: '123 Main Street',
          inventoryCount: 6,
          criticalCount: 1,
          moveCount: 1,
          lowCount: 1,
          attentionCount: 3,
          rooms: [
            {
              id: 'room-1',
              name: 'Supply',
              buildingId: 'building-1',
              reservedKind: null,
              canCapture: true,
              cameraLive: true,
              inventoryCount: 4,
              criticalCount: 1,
              moveCount: 1,
              lowCount: 1,
              attentionCount: 3,
            },
            {
              id: 'room-2',
              name: 'Receiving',
              buildingId: 'building-1',
              reservedKind: 'receiving',
              canCapture: false,
              cameraLive: false,
              inventoryCount: 2,
              criticalCount: 0,
              moveCount: 0,
              lowCount: 0,
              attentionCount: 0,
            },
          ],
        },
      ],
    });
  });

  it('preserves null-building rooms in one deterministic synthetic group', () => {
    const result = buildMobileLocations({
      buildings: [],
      locations: [
        {
          id: 'room-2',
          name: 'Unassigned',
          buildingId: null,
          sortOrder: 0,
          cameraIds: [],
          cameraLive: false,
          cameraLastSeenAt: null,
        },
        {
          id: 'room-1',
          name: 'Pantry',
          buildingId: null,
          sortOrder: 1,
          cameraIds: [],
          cameraLive: false,
          cameraLastSeenAt: null,
        },
      ],
      rollups: [
        {
          locationId: 'room-2',
          name: 'Unassigned',
          cameraLive: false,
          itemCount: 2,
          belowParCount: 1,
          criticalCount: 1,
          moveCount: 0,
          lowCount: 0,
          parSet: 1,
          parTotal: 2,
          worst: 'critical',
        },
      ],
    });

    expect(result.buildings).toHaveLength(1);
    expect(result.buildings[0]).toMatchObject({
      id: null,
      name: 'No building',
      address: null,
      inventoryCount: 2,
      attentionCount: 1,
    });
    expect(result.buildings[0]?.rooms.map((room) => room.id)).toEqual(['room-1', 'room-2']);
    expect(result.buildings[0]?.rooms[1]).toMatchObject({
      reservedKind: 'unassigned',
      canCapture: false,
    });
  });

  it('preserves an orphaned non-null building room exactly once with its rollup counts', () => {
    const result = buildMobileLocations({
      buildings: [],
      locations: [
        {
          id: 'room-orphan',
          name: 'Legacy supply',
          buildingId: 'building-missing',
          sortOrder: 0,
          cameraIds: [],
          cameraLive: false,
          cameraLastSeenAt: null,
        },
      ],
      rollups: [
        {
          locationId: 'room-orphan',
          name: 'Legacy supply',
          cameraLive: false,
          itemCount: 7,
          belowParCount: 6,
          criticalCount: 2,
          moveCount: 3,
          lowCount: 1,
          parSet: 7,
          parTotal: 7,
          worst: 'critical',
        },
      ],
    });

    expect(result.buildings).toEqual([
      {
        id: null,
        name: 'No building',
        address: null,
        inventoryCount: 7,
        criticalCount: 2,
        moveCount: 3,
        lowCount: 1,
        attentionCount: 6,
        rooms: [
          {
            id: 'room-orphan',
            name: 'Legacy supply',
            buildingId: 'building-missing',
            reservedKind: null,
            canCapture: true,
            cameraLive: false,
            inventoryCount: 7,
            criticalCount: 2,
            moveCount: 3,
            lowCount: 1,
            attentionCount: 6,
          },
        ],
      },
    ]);
    expect(
      result.buildings
        .flatMap((building) => building.rooms)
        .filter((room) => room.id === 'room-orphan'),
    ).toHaveLength(1);
  });
});
