import { describe, it, expect } from 'vitest';
import { buildUsuals, USUALS_LIMIT, type RoomHistoryEntry } from '../usuals';

const NOW = new Date('2026-07-15T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

const move = (
  o: Partial<RoomHistoryEntry> & Pick<RoomHistoryEntry, 'productKey' | 'quantity' | 'at'>,
): RoomHistoryEntry => ({
  productName: o.productKey,
  toRoomId: 'supply',
  ...o,
});

describe('buildUsuals', () => {
  it('offers what this room actually gets, most-asked-for first', () => {
    const usuals = buildUsuals(
      [
        move({ productKey: 'soap', quantity: 12, at: daysAgo(1) }),
        move({ productKey: 'soap', quantity: 12, at: daysAgo(8) }),
        move({ productKey: 'soap', quantity: 12, at: daysAgo(15) }),
        move({ productKey: 'gloves', quantity: 6, at: daysAgo(2) }),
      ],
      'supply',
      { now: NOW },
    );
    expect(usuals.map((u) => u.productKey)).toEqual(['soap', 'gloves']);
  });

  it('starts each one at what the room usually gets', () => {
    const [soap] = buildUsuals(
      [
        move({ productKey: 'soap', quantity: 12, at: daysAgo(1) }),
        move({ productKey: 'soap', quantity: 12, at: daysAgo(8) }),
      ],
      'supply',
      { now: NOW },
    );
    expect(soap?.suggested).toEqual({ quantity: 12, basis: 'usual', samples: 2 });
  });

  it('admits when it has only seen something once', () => {
    // A single sighting is a memory, not a habit. The copy must not overclaim.
    const [soap] = buildUsuals(
      [move({ productKey: 'soap', quantity: 7, at: daysAgo(2) })],
      'supply',
      {
        now: NOW,
      },
    );
    expect(soap?.suggested?.basis).toBe('last');
  });

  it('keeps each room to its own appetite', () => {
    const history = [
      move({ productKey: 'soap', quantity: 12, at: daysAgo(1) }),
      move({ productKey: 'towels', quantity: 2, at: daysAgo(1), toRoomId: 'closet' }),
    ];
    expect(buildUsuals(history, 'supply', { now: NOW }).map((u) => u.productKey)).toEqual(['soap']);
    expect(buildUsuals(history, 'closet', { now: NOW }).map((u) => u.productKey)).toEqual([
      'towels',
    ]);
  });

  it('forgets what the room stopped stocking', () => {
    // suggestMoveQuantity already ignores habits older than its window; a product
    // whose whole history is stale should not be offered at all.
    expect(
      buildUsuals([move({ productKey: 'soap', quantity: 9, at: daysAgo(200) })], 'supply', {
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('says nothing for a room with no history — no guesses', () => {
    expect(buildUsuals([], 'supply', { now: NOW })).toEqual([]);
  });

  it('does not offer a wall of chips', () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      move({ productKey: `p${i}`, quantity: 2, at: daysAgo(i + 1) }),
    );
    expect(buildUsuals(many, 'supply', { now: NOW })).toHaveLength(USUALS_LIMIT);
  });

  it('breaks a tie toward what was moved most recently', () => {
    const usuals = buildUsuals(
      [
        move({ productKey: 'old', quantity: 3, at: daysAgo(20) }),
        move({ productKey: 'recent', quantity: 3, at: daysAgo(1) }),
      ],
      'supply',
      { now: NOW },
    );
    expect(usuals[0]?.productKey).toBe('recent');
  });

  it('carries the name people actually read, not the key', () => {
    const [u] = buildUsuals(
      [move({ productKey: 'soap-4oz', productName: 'Hand Soap 4oz', quantity: 3, at: daysAgo(1) })],
      'supply',
      { now: NOW },
    );
    expect(u?.productName).toBe('Hand Soap 4oz');
  });
});
