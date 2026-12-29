import { describe, it, expect } from 'vitest';
import { validateMoveLines, groupRoomsByBuilding, type MoveCandidate } from '../move-plan';

const stock: MoveCandidate[] = [
  { itemId: 'a', displayName: 'Mountain Dew 12pk', quantityOnHand: 18 },
  { itemId: 'b', displayName: 'Trash bags', quantityOnHand: 30 },
  { itemId: 'c', displayName: 'Toothbrushes', quantityOnHand: 0 },
];

describe('validateMoveLines', () => {
  it('keeps lines within on-hand and drops unselected ones', () => {
    const res = validateMoveLines([{ itemId: 'a', quantity: 2 }], stock);
    expect(res.ok).toBe(true);
    expect(res.lines).toEqual([{ itemId: 'a', quantity: 2 }]);
  });

  it('rejects a quantity above what is on hand, naming the item', () => {
    const res = validateMoveLines([{ itemId: 'a', quantity: 19 }], stock);
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual([{ itemId: 'a', message: 'Only 18 of Mountain Dew 12pk on hand.' }]);
  });

  it('rejects a zero or negative quantity — a checked row must move something', () => {
    expect(validateMoveLines([{ itemId: 'a', quantity: 0 }], stock).ok).toBe(false);
    expect(validateMoveLines([{ itemId: 'a', quantity: -3 }], stock).ok).toBe(false);
  });

  it('rejects an item that is not in the room at all', () => {
    const res = validateMoveLines([{ itemId: 'zzz', quantity: 1 }], stock);
    expect(res.ok).toBe(false);
    expect(res.errors[0]?.message).toMatch(/no longer in this room/i);
  });

  it('rejects an empty selection — nothing to move', () => {
    expect(validateMoveLines([], stock).ok).toBe(false);
  });

  it('reports every bad line at once, not just the first', () => {
    const res = validateMoveLines(
      [
        { itemId: 'a', quantity: 99 },
        { itemId: 'b', quantity: 1 },
        { itemId: 'c', quantity: 1 },
      ],
      stock,
    );
    expect(res.ok).toBe(false);
    expect(res.errors.map((e) => e.itemId)).toEqual(['a', 'c']);
  });
});

describe('groupRoomsByBuilding', () => {
  const epic = { id: 'b1', name: 'Epic' };
  const lives = { id: 'b2', name: 'Lives' };

  it('groups destinations under their building, both sorted by name', () => {
    expect(
      groupRoomsByBuilding([
        { roomId: 'r2', name: 'Storage', building: lives },
        { roomId: 'r1', name: 'Storage', building: epic },
        { roomId: 'r3', name: 'Closet', building: epic },
      ]),
    ).toEqual([
      {
        buildingId: 'b1',
        buildingName: 'Epic',
        rooms: [
          { roomId: 'r3', name: 'Closet', building: epic },
          { roomId: 'r1', name: 'Storage', building: epic },
        ],
      },
      {
        buildingId: 'b2',
        buildingName: 'Lives',
        rooms: [{ roomId: 'r2', name: 'Storage', building: lives }],
      },
    ]);
  });

  it('keeps same-named rooms in different buildings distinct (the wrong-facility bug)', () => {
    const groups = groupRoomsByBuilding([
      { roomId: 'r1', name: 'Storage', building: epic },
      { roomId: 'r2', name: 'Storage', building: lives },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.buildingName)).toEqual(['Epic', 'Lives']);
  });

  // A room always belongs to exactly one building, so two groups can never
  // carry the same label — the failure this picker exists to prevent.
  it('never emits two groups with the same label', () => {
    const groups = groupRoomsByBuilding([
      { roomId: 'r1', name: 'Storage', building: epic },
      { roomId: 'r2', name: 'Closet', building: epic },
      { roomId: 'r3', name: 'Storage', building: lives },
    ]);
    const labels = groups.map((g) => g.buildingName);
    expect(new Set(labels).size).toBe(labels.length);
  });
});
