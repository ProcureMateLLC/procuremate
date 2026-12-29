import { describe, it, expect } from 'vitest';
import { resolveRef, toChangeFilter, compactActivityRows } from '../activity';
import type { ChangeRow } from '../changes';

describe('resolveRef', () => {
  const rooms = [
    { id: 'r-1', name: 'Basement Storage' },
    { id: 'r-2', name: 'Med Room' },
    { id: 'r-3', name: 'Pantry' },
  ];

  it('returns none when no query given', () => {
    expect(resolveRef(rooms, undefined)).toEqual({ kind: 'none' });
    expect(resolveRef(rooms, '  ')).toEqual({ kind: 'none' });
  });

  it('matches exactly, case-insensitive', () => {
    expect(resolveRef(rooms, 'basement storage')).toEqual({
      kind: 'match',
      id: 'r-1',
      name: 'Basement Storage',
    });
  });

  it('falls back to a unique substring match', () => {
    expect(resolveRef(rooms, 'med')).toEqual({ kind: 'match', id: 'r-2', name: 'Med Room' });
  });

  it('misses with the available names when nothing (or too much) matches', () => {
    expect(resolveRef(rooms, 'garage')).toEqual({
      kind: 'miss',
      available: ['Basement Storage', 'Med Room', 'Pantry'],
    });
    // Ambiguous substring ("r" hits several) also misses rather than guessing.
    expect(resolveRef(rooms, 'r')).toMatchObject({ kind: 'miss' });
  });
});

describe('toChangeFilter', () => {
  const NOW = 1_800_000_000_000;

  it('maps moves to the transfer action and days to a cutoff', () => {
    expect(toChangeFilter({ direction: 'moves', days: 7 }, 'r-1', 'u-1', NOW)).toEqual({
      action: 'transfer',
      itemQuery: undefined,
      roomId: 'r-1',
      actorId: 'u-1',
      cutoff: NOW - 7 * 86_400_000,
    });
  });

  it('leaves in/out to the compaction step (transfers must stay visible)', () => {
    expect(toChangeFilter({ direction: 'in' }, undefined, undefined, NOW).action).toBeUndefined();
    expect(toChangeFilter({ direction: 'out' }, undefined, undefined, NOW).action).toBeUndefined();
  });
});

const changeRow = (over: Partial<Extract<ChangeRow, { kind: 'change' }>>): ChangeRow => ({
  kind: 'change',
  id: 'c-1',
  createdAt: '2026-07-16T10:00:00Z',
  itemId: 'i-1',
  name: 'Soda',
  delta: -4,
  before: 10,
  after: 6,
  source: 'manual',
  actorId: 'u-1',
  actorName: 'Jamie',
  roomId: 'r-1',
  ...over,
});

const transferRow = (over: Partial<Extract<ChangeRow, { kind: 'transfer' }>>): ChangeRow => ({
  kind: 'transfer',
  id: 't-1',
  createdAt: '2026-07-16T11:00:00Z',
  name: 'Soda',
  quantity: 6,
  fromRoomId: 'r-1',
  toRoomId: 'r-2',
  fromRoomName: 'Basement Storage',
  toRoomName: 'Med Room',
  actorId: 'u-2',
  actorName: 'Chris',
  ...over,
});

describe('compactActivityRows', () => {
  const roomNames = new Map([
    ['r-1', 'Basement Storage'],
    ['r-2', 'Med Room'],
  ]);

  it('compacts a change row with who, event type, and room', () => {
    const [e] = compactActivityRows([changeRow({})], roomNames, {});
    expect(e).toEqual({
      id: 'c-1',
      when: '2026-07-16T10:00:00Z',
      event: 'adjusted',
      source: 'manual',
      item: 'Soda',
      quantity: 4,
      delta: -4,
      room: 'Basement Storage',
      who: 'Jamie',
    });
  });

  it('reads an attributed room-QR pull as consumed, not an adjusted write-down', () => {
    // Same shape as a manual write-down (source 'manual', negative delta) — only the
    // room-QR note disambiguates it. Must match the per-item Timeline's classification.
    const note = JSON.stringify({ kind: 'room_qr', action: 'consume', submitter: 'Maria' });
    const [e] = compactActivityRows(
      [changeRow({ delta: -2, source: 'manual', note })],
      roomNames,
      {},
    );
    expect(e).toMatchObject({ event: 'consumed', delta: -2 });
  });

  it('compacts a transfer row as a move with both endpoints and who', () => {
    const [e] = compactActivityRows([transferRow({})], roomNames, {});
    expect(e).toEqual({
      id: 't-1',
      when: '2026-07-16T11:00:00Z',
      event: 'moved',
      source: 'move',
      item: 'Soda',
      quantity: 6,
      fromRoom: 'Basement Storage',
      toRoom: 'Med Room',
      who: 'Chris',
    });
  });

  it("direction 'in' keeps positive changes and moves INTO the queried room", () => {
    const rows = [
      changeRow({ id: 'c-in', delta: 12, source: 'vendor_delivery' }),
      changeRow({ id: 'c-out', delta: -3 }),
      transferRow({ id: 't-into', toRoomId: 'r-9', toRoomName: 'Floor 2' }),
      transferRow({ id: 't-outof', fromRoomId: 'r-9', fromRoomName: 'Floor 2', toRoomId: 'r-2' }),
    ];
    const events = compactActivityRows(rows, roomNames, { direction: 'in', roomId: 'r-9' });
    expect(events.map((e) => e.event)).toEqual(['received', 'moved']);
    expect(events[1]).toMatchObject({ toRoom: 'Floor 2' });
  });

  it("direction 'out' without a room keeps only negative change rows (a move is net-zero)", () => {
    const rows = [changeRow({ delta: -3 }), changeRow({ id: 'c2', delta: 5 }), transferRow({})];
    const events = compactActivityRows(rows, roomNames, { direction: 'out' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ delta: -3 });
  });

  it('carries the burst count through and respects the limit', () => {
    const rows = [changeRow({ count: 5 }), changeRow({ id: 'c2' }), changeRow({ id: 'c3' })];
    const events = compactActivityRows(rows, roomNames, { limit: 2 });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ count: 5 });
  });

  it('preserves stable ids and normalizes source attribution for mobile filters', () => {
    const events = compactActivityRows(
      [
        changeRow({ id: 'camera-1', source: 'camera' }),
        changeRow({ id: 'manual-1', source: 'manual' }),
        changeRow({ id: 'delivery-1', source: 'vendor_delivery', delta: 8 }),
        transferRow({ id: 'move-1' }),
      ],
      roomNames,
    );

    expect(events.map(({ id, source }) => ({ id, source }))).toEqual([
      { id: 'camera-1', source: 'camera' },
      { id: 'manual-1', source: 'manual' },
      { id: 'delivery-1', source: 'delivery' },
      { id: 'move-1', source: 'move' },
    ]);
  });

  it('applies source filters before the output limit', () => {
    const events = compactActivityRows(
      [
        changeRow({ id: 'camera-1', source: 'camera' }),
        changeRow({ id: 'manual-1', source: 'manual' }),
        changeRow({ id: 'delivery-1', source: 'purchased', delta: 8 }),
      ],
      roomNames,
      { source: 'deliveries', limit: 1 },
    );

    expect(events.map((event) => event.id)).toEqual(['delivery-1']);
  });

  it('keeps returns out of the deliveries source filter', () => {
    const rows = [
      changeRow({ id: 'return-1', source: 'customer_return', delta: 2 }),
      changeRow({ id: 'delivery-1', source: 'vendor_delivery', delta: 8 }),
    ];

    expect(compactActivityRows(rows, roomNames).map((event) => event.source)).toEqual([
      'other',
      'delivery',
    ]);
    expect(
      compactActivityRows(rows, roomNames, { source: 'deliveries' }).map((event) => event.id),
    ).toEqual(['delivery-1']);
  });

  it('reports rearrangements as camera activity with no count change', () => {
    const cameraInfo: ChangeRow = {
      kind: 'camera_info',
      id: 'camera-info-1',
      createdAt: '2026-08-18T12:00:00Z',
      name: 'Items rearranged',
      detail: 'Gloves moved within the shelf.',
      source: 'camera',
      roomId: 'r-1',
      actorId: null,
      actorName: null,
    };

    expect(compactActivityRows([cameraInfo], roomNames)).toEqual([
      {
        id: 'camera-info-1',
        when: '2026-08-18T12:00:00Z',
        event: 'rearranged',
        source: 'camera',
        item: 'Items rearranged',
        quantity: 0,
        room: 'Basement Storage',
        who: null,
      },
    ]);
    expect(compactActivityRows([cameraInfo], roomNames, { direction: 'out' })).toEqual([]);
  });
});
