import { describe, expect, it } from 'vitest';
import {
  buildMobileInventoryPage,
  decodeInventoryCursor,
  encodeInventoryCursor,
  type MobileInventorySourceRow,
} from '../inventory';

function row(overrides: Partial<MobileInventorySourceRow> = {}): MobileInventorySourceRow {
  return {
    id: 'item-1',
    canonical_item_id: 'canonical-1',
    display_name: 'Gloves',
    unit: 'box',
    category: 'PPE',
    brand: null,
    quantity_on_hand: 10,
    reorder_point: 8,
    last_updated_at: '2026-07-28T12:00:00.000Z',
    room_id: 'room-1',
    rooms: {
      id: 'room-1',
      name: 'Supply',
      location_id: 'building-1',
      building: { id: 'building-1', name: 'Main' },
    },
    ...overrides,
  };
}

describe('buildMobileInventoryPage', () => {
  it('keeps absolute health separate from the actionable verdict', () => {
    const result = buildMobileInventoryPage({
      rows: [row({ quantity_on_hand: 6 })],
      verdicts: new Map([['item-1', 'move']]),
      pendingCounts: new Map([['item-1', 2]]),
    });

    expect(result.items[0]).toMatchObject({
      status: 'getting_low',
      verdict: 'move',
      pendingReviewCount: 2,
      conflictOpenId: null,
    });
  });

  it('preserves all five absolute statuses including help_me', () => {
    const result = buildMobileInventoryPage({
      rows: [
        row({ id: 'a-help', canonical_item_id: null }),
        row({ id: 'b-running', quantity_on_hand: 0, reorder_point: 2 }),
        row({ id: 'c-getting', quantity_on_hand: 3, reorder_point: 4 }),
        row({ id: 'd-plenty', quantity_on_hand: 6, reorder_point: 2 }),
        row({ id: 'e-over', quantity_on_hand: 60, reorder_point: 2 }),
      ],
      verdicts: new Map(),
      pendingCounts: new Map(),
    });

    expect(result.items.map(({ id, status }) => [id, status])).toEqual([
      ['a-help', 'help_me'],
      ['b-running', 'running_low'],
      ['c-getting', 'getting_low'],
      ['d-plenty', 'plenty'],
      ['e-over', 'overstocked'],
    ]);
    expect(result.items.every((item) => item.verdict === 'ok')).toBe(true);
  });

  it('serializes no_target as plenty — the wire stays at the five released values (PM-432)', () => {
    // Released handheld builds switch exhaustively on the five MobileItemStatus
    // values with no default branch, so 'no_target' cannot cross the wire until
    // an app release handles unknown statuses. A par-less item must still never
    // read critical/low, so it ships as the calm 'plenty'.
    const result = buildMobileInventoryPage({
      rows: [
        row({ id: 'a-empty-unset', quantity_on_hand: 0, reorder_point: null }),
        row({ id: 'b-stocked-unset', quantity_on_hand: 50, reorder_point: 0 }),
      ],
      verdicts: new Map(),
      pendingCounts: new Map(),
    });

    expect(result.items.map(({ id, status }) => [id, status])).toEqual([
      ['a-empty-unset', 'plenty'],
      ['b-stocked-unset', 'plenty'],
    ]);
  });

  it('normalizes sole relation arrays and fails closed for missing or multiple embeds', () => {
    const result = buildMobileInventoryPage({
      rows: [
        row({
          id: 'array',
          rooms: [
            {
              id: 'room-2',
              name: 'Pantry',
              location_id: 'building-2',
              building: [{ id: 'embedded-building-id', name: 'Annex' }],
            },
          ],
        }),
        row({ id: 'missing', rooms: null }),
        row({
          id: 'multi-room',
          rooms: [
            {
              id: 'room-a',
              name: 'A',
              location_id: 'building-a',
              building: { id: 'building-a', name: 'A' },
            },
            {
              id: 'room-b',
              name: 'B',
              location_id: 'building-b',
              building: { id: 'building-b', name: 'B' },
            },
          ],
        }),
        row({
          id: 'multi-building',
          rooms: {
            id: 'room-3',
            name: 'Closet',
            location_id: 'building-3',
            building: [
              { id: 'building-3', name: 'Main' },
              { id: 'building-other', name: 'Wrong' },
            ],
          },
        }),
      ],
      verdicts: new Map(),
      pendingCounts: new Map(),
    });

    const byId = new Map(result.items.map((item) => [item.id, item]));
    expect(byId.get('array')).toMatchObject({
      room: { id: 'room-2', name: 'Pantry' },
      building: { id: 'building-2', name: 'Annex' },
    });
    expect(byId.get('missing')).toMatchObject({ room: null, building: null });
    expect(byId.get('multi-room')).toMatchObject({ room: null, building: null });
    expect(byId.get('multi-building')).toMatchObject({
      room: { id: 'room-3', name: 'Closet' },
      building: null,
    });
  });

  it('filters the complete stable-id set before slicing and returns filtered totals', () => {
    const result = buildMobileInventoryPage({
      rows: [
        row({ id: 'z-last', display_name: 'Gloves XL', quantity_on_hand: 2 }),
        row({ id: 'a-first', display_name: '  GLOVES small  ', quantity_on_hand: 10 }),
        row({ id: 'm-other', display_name: 'Soap', quantity_on_hand: 10 }),
      ],
      verdicts: new Map([
        ['a-first', 'move'],
        ['z-last', 'restock'],
      ]),
      pendingCounts: new Map([
        ['a-first', 3],
        ['z-last', 1],
      ]),
      openConflictIds: new Map([['z-last', 'conflict-new']]),
      filters: { q: 'gloves' },
      afterId: 'a-first',
      limit: 1,
    });

    expect(result.total).toBe(2);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id: 'z-last',
      status: 'running_low',
      verdict: 'restock',
      pendingReviewCount: 1,
      conflictOpenId: 'conflict-new',
    });
    expect(result.nextCursor).toBeNull();
  });

  it('applies exact room, building, status, and verdict filters before pagination', () => {
    const result = buildMobileInventoryPage({
      rows: [
        row({ id: 'a', quantity_on_hand: 6 }),
        row({
          id: 'b',
          room_id: 'room-2',
          quantity_on_hand: 2,
          rooms: {
            id: 'room-2',
            name: 'Pantry',
            location_id: 'building-2',
            building: { id: 'building-2', name: 'Annex' },
          },
        }),
      ],
      verdicts: new Map([
        ['a', 'move'],
        ['b', 'restock'],
      ]),
      pendingCounts: new Map(),
      filters: {
        room: 'room-1',
        building: 'building-1',
        status: 'getting_low',
        verdict: 'move',
      },
    });

    expect(result.items.map((item) => item.id)).toEqual(['a']);
    expect(result.total).toBe(1);
  });

  it.each([
    ['needs_review', 1, null],
    ['conflict', 0, '66666666-6666-4666-8666-666666666666'],
  ] as const)('applies review filter %s before pagination', (review, pendingCount, conflictId) => {
    const result = buildMobileInventoryPage({
      rows: [row()],
      verdicts: new Map(),
      pendingCounts: new Map([['item-1', pendingCount]]),
      openConflictIds: conflictId === null ? new Map() : new Map([['item-1', conflictId]]),
      filters: { review },
    });
    expect(result.items).toHaveLength(1);
    const hidden = buildMobileInventoryPage({
      rows: [row()],
      verdicts: new Map(),
      pendingCounts: new Map(),
      openConflictIds: new Map(),
      filters: { review },
    });
    expect(hidden.items).toEqual([]);
  });

  it('encodes the last stable id after filtered pagination', () => {
    const input = {
      rows: [row({ id: 'c' }), row({ id: 'a' }), row({ id: 'b' })],
      verdicts: new Map<string, 'ok'>(),
      pendingCounts: new Map<string, number>(),
      limit: 1,
    };

    const first = buildMobileInventoryPage(input);
    expect(first.items[0]?.id).toBe('a');
    expect(first.nextCursor).not.toBeNull();

    const second = buildMobileInventoryPage({
      ...input,
      afterId: decodeInventoryCursor(first.nextCursor ?? ''),
    });
    expect(second.items[0]?.id).toBe('b');
  });

  it('does not duplicate, skip, or reject when earlier rows change between pages', () => {
    const first = buildMobileInventoryPage({
      rows: [row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' }), row({ id: 'd' })],
      verdicts: new Map(),
      pendingCounts: new Map(),
      limit: 2,
    });

    expect(first.items.map((item) => item.id)).toEqual(['a', 'b']);
    const afterId = decodeInventoryCursor(first.nextCursor ?? '');

    const second = buildMobileInventoryPage({
      // `a` and the cursor anchor `b` were removed; `aa` was inserted before
      // the anchor. Stable keyset pagination still resumes strictly after `b`.
      rows: [row({ id: 'aa' }), row({ id: 'c' }), row({ id: 'd' })],
      verdicts: new Map(),
      pendingCounts: new Map(),
      afterId,
      limit: 2,
    });

    expect(second.items.map((item) => item.id)).toEqual(['c', 'd']);
    expect(second.nextCursor).toBeNull();
  });
});

describe('inventory cursor', () => {
  it('round-trips a versioned base64url keyset position with matching filters', () => {
    const filters = { q: ' gloves ', verdict: 'move' as const };
    const cursor = encodeInventoryCursor('item-0042', filters);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeInventoryCursor(cursor, filters)).toBe('item-0042');
  });

  it('rejects a cursor replayed with different filters', () => {
    const cursor = encodeInventoryCursor('item-0042', { q: 'gloves' });

    expect(() => decodeInventoryCursor(cursor, { q: 'soap' })).toThrow();
  });

  it('binds cursors to their review filter', () => {
    const cursor = encodeInventoryCursor('item-0042', { review: 'needs_review' });

    expect(() => decodeInventoryCursor(cursor, { review: 'conflict' })).toThrow();
  });

  it.each([
    '',
    'not-base64!',
    Buffer.from('inventory:v1:1').toString('base64url'),
    Buffer.from(JSON.stringify({ version: 2, afterId: '', filters: '[]' })).toString('base64url'),
    Buffer.from('inventory:v1:-1').toString('base64url'),
    `${Buffer.from('inventory:v1:1').toString('base64url')}=`,
    'a'.repeat(1025),
  ])('rejects malformed, noncanonical, or oversized cursor %s', (cursor) => {
    expect(() => decodeInventoryCursor(cursor)).toThrow();
  });
});
