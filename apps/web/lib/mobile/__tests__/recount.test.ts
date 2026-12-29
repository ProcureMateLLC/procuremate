import { describe, expect, it } from 'vitest';
import type { CountFreshness } from '@/lib/inventory/count-freshness';
import {
  buildMobileRecountPlan,
  countSuggestedRecountRooms,
  isRecountSuggested,
  recountRoomsFromLocations,
  type MobileRecountRoomInput,
} from '../recount';

const generatedAt = '2026-09-02T12:00:00.000Z';

function room(overrides: Partial<MobileRecountRoomInput> & { id: string }): MobileRecountRoomInput {
  return {
    name: `Room ${overrides.id}`,
    buildingName: 'Main',
    itemCount: 3,
    reservedKind: null,
    ...overrides,
  };
}

function freshness(
  tier: CountFreshness['tier'],
  overrides: Partial<CountFreshness> = {},
): CountFreshness {
  const labels: Record<CountFreshness['tier'], string> = {
    fresh: 'Counted 3 days ago',
    aging: 'Counted 3 weeks ago',
    stale: 'Not counted in 6 weeks',
    never: 'Never counted',
  };
  return {
    tier,
    label: labels[tier],
    sublabel: tier === 'never' ? null : 'Last count matched',
    lastCountedAt: tier === 'never' ? null : '2026-08-30T09:00:00.000Z',
    lastCountDrift: tier === 'never' ? null : { differed: 0, lines: 4 },
    ...overrides,
  };
}

describe('isRecountSuggested', () => {
  it('suggests a count only for stocked rooms never counted or counted long ago', () => {
    expect(isRecountSuggested('never', 3)).toBe(true);
    expect(isRecountSuggested('stale', 1)).toBe(true);
    expect(isRecountSuggested('aging', 3)).toBe(false);
    expect(isRecountSuggested('fresh', 3)).toBe(false);
  });

  it('never asks for a count in a room with nothing stocked, however old its last count', () => {
    expect(isRecountSuggested('never', 0)).toBe(false);
    expect(isRecountSuggested('stale', 0)).toBe(false);
    expect(isRecountSuggested('aging', 0)).toBe(false);
    expect(isRecountSuggested('fresh', 0)).toBe(false);
  });
});

describe('buildMobileRecountPlan', () => {
  it('orders rooms never, stale, aging, fresh, then by name, then id', () => {
    const plan = buildMobileRecountPlan({
      rooms: [
        room({ id: 'fresh-b', name: 'Pantry' }),
        room({ id: 'aging-a', name: 'Closet' }),
        room({ id: 'stale-z', name: 'Zed room' }),
        room({ id: 'never-2', name: 'Supply' }),
        room({ id: 'never-1', name: 'Supply' }),
        room({ id: 'stale-a', name: 'annex' }),
        room({ id: 'fresh-a', name: 'Kitchen' }),
      ],
      freshness: {
        'fresh-b': freshness('fresh'),
        'fresh-a': freshness('fresh'),
        'aging-a': freshness('aging'),
        'stale-z': freshness('stale'),
        'stale-a': freshness('stale'),
        'never-2': freshness('never'),
        'never-1': freshness('never'),
      },
      generatedAt,
    });

    expect(plan.generatedAt).toBe(generatedAt);
    expect(plan.rooms.map((entry) => entry.id)).toEqual([
      'never-1',
      'never-2',
      'stale-a',
      'stale-z',
      'aging-a',
      'fresh-a',
      'fresh-b',
    ]);
  });

  it('maps each room with its freshness line, item count, and whether a count is suggested', () => {
    const plan = buildMobileRecountPlan({
      rooms: [
        room({ id: 'r1', name: 'Supply', buildingName: 'East wing', itemCount: 12 }),
        room({ id: 'r2', name: 'Closet', itemCount: 4 }),
      ],
      freshness: {
        r1: freshness('fresh', { sublabel: 'Last count found 3 differences' }),
        r2: freshness('stale'),
      },
      generatedAt,
    });

    expect(plan.rooms).toEqual([
      {
        id: 'r2',
        name: 'Closet',
        buildingName: 'Main',
        itemCount: 4,
        lastCountedAt: '2026-08-30T09:00:00.000Z',
        freshness: {
          tier: 'stale',
          label: 'Not counted in 6 weeks',
          sublabel: 'Last count matched',
        },
        suggested: true,
      },
      {
        id: 'r1',
        name: 'Supply',
        buildingName: 'East wing',
        itemCount: 12,
        lastCountedAt: '2026-08-30T09:00:00.000Z',
        freshness: {
          tier: 'fresh',
          label: 'Counted 3 days ago',
          sublabel: 'Last count found 3 differences',
        },
        suggested: false,
      },
    ]);
  });

  it('keeps an empty room in the plan, in freshness order, but never suggests counting it', () => {
    // A single-room count of the empty closet still renders "Nothing is
    // stocked here yet"; only the nudges leave it alone.
    const plan = buildMobileRecountPlan({
      rooms: [
        room({ id: 'empty-never', name: 'Empty closet', itemCount: 0 }),
        room({ id: 'empty-stale', name: 'Bare shelf', itemCount: 0 }),
        room({ id: 'stocked-never', name: 'Supply', itemCount: 5 }),
      ],
      freshness: { 'empty-stale': freshness('stale') },
      generatedAt,
    });

    expect(plan.rooms.map(({ id, suggested }) => ({ id, suggested }))).toEqual([
      { id: 'empty-never', suggested: false },
      { id: 'stocked-never', suggested: true },
      { id: 'empty-stale', suggested: false },
    ]);
  });

  it('treats a room the freshness read did not mention as never counted', () => {
    const plan = buildMobileRecountPlan({
      rooms: [room({ id: 'quiet' })],
      freshness: {},
      generatedAt,
    });

    expect(plan.rooms).toEqual([
      expect.objectContaining({
        id: 'quiet',
        lastCountedAt: null,
        freshness: { tier: 'never', label: 'Never counted', sublabel: null },
        suggested: true,
      }),
    ]);
  });

  it('never lists a reserved room, whatever its freshness says', () => {
    const plan = buildMobileRecountPlan({
      rooms: [
        room({ id: 'unassigned', name: 'Unassigned', reservedKind: 'unassigned' }),
        room({ id: 'receiving', name: 'Receiving', reservedKind: 'receiving' }),
        room({ id: 'supply', name: 'Supply' }),
      ],
      freshness: { supply: freshness('fresh') },
      generatedAt,
    });

    expect(plan.rooms.map((entry) => entry.id)).toEqual(['supply']);
  });

  it('is empty for an org with only reserved rooms', () => {
    expect(
      buildMobileRecountPlan({
        rooms: [room({ id: 'unassigned', name: 'Unassigned', reservedKind: 'unassigned' })],
        freshness: {},
        generatedAt,
      }).rooms,
    ).toEqual([]);
  });
});

describe('countSuggestedRecountRooms', () => {
  it('counts exactly the rooms the plan marks suggested, so Today and the plan agree', () => {
    const input = {
      rooms: [
        room({ id: 'never' }),
        room({ id: 'stale' }),
        room({ id: 'aging' }),
        room({ id: 'fresh' }),
        room({ id: 'empty', itemCount: 0 }),
        room({ id: 'unassigned', name: 'Unassigned', reservedKind: 'unassigned' as const }),
      ],
      freshness: {
        stale: freshness('stale'),
        aging: freshness('aging'),
        fresh: freshness('fresh'),
      },
      generatedAt,
    };

    // Never + stale; the empty never-counted room and the reserved room do not count.
    expect(countSuggestedRecountRooms(input)).toBe(2);
    expect(countSuggestedRecountRooms(input)).toBe(
      buildMobileRecountPlan(input).rooms.filter((entry) => entry.suggested).length,
    );
  });
});

describe('recountRoomsFromLocations', () => {
  it('flattens the room list the handheld already reads, keeping building name and item count', () => {
    const baseRoom = {
      buildingId: 'b1',
      canCapture: true,
      cameraLive: false,
      criticalCount: 0,
      moveCount: 0,
      lowCount: 0,
      attentionCount: 0,
    };
    const baseBuilding = {
      address: null,
      inventoryCount: 0,
      criticalCount: 0,
      moveCount: 0,
      lowCount: 0,
      attentionCount: 0,
    };

    expect(
      recountRoomsFromLocations({
        buildings: [
          {
            ...baseBuilding,
            id: 'b1',
            name: 'Main',
            rooms: [
              { ...baseRoom, id: 'r1', name: 'Supply', reservedKind: null, inventoryCount: 7 },
              {
                ...baseRoom,
                id: 'r2',
                name: 'Receiving',
                reservedKind: 'receiving',
                canCapture: false,
                inventoryCount: 2,
              },
            ],
          },
          {
            ...baseBuilding,
            id: null,
            name: 'No building',
            rooms: [
              {
                ...baseRoom,
                id: 'r3',
                name: 'Shed',
                buildingId: null,
                reservedKind: null,
                inventoryCount: 0,
              },
            ],
          },
        ],
      }),
    ).toEqual([
      { id: 'r1', name: 'Supply', buildingName: 'Main', itemCount: 7, reservedKind: null },
      {
        id: 'r2',
        name: 'Receiving',
        buildingName: 'Main',
        itemCount: 2,
        reservedKind: 'receiving',
      },
      { id: 'r3', name: 'Shed', buildingName: 'No building', itemCount: 0, reservedKind: null },
    ]);
  });
});
