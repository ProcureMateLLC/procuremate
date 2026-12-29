import { describe, it, expect } from 'vitest';
import {
  buildChangeRows,
  filterChangeRows,
  groupChangeRows,
  type ChangeRow,
  type RawChange,
  type RawTransfer,
  type ItemMeta,
} from '../changes';

const itemMeta = new Map<string, ItemMeta>([
  ['src', { name: 'Gloves', roomId: 'supply' }],
  ['dst', { name: 'Gloves', roomId: 'med' }],
  ['solo', { name: 'Masks', roomId: 'supply' }],
]);
const roomNames = new Map([
  ['supply', 'Supply room'],
  ['med', 'Med room'],
]);
const onHand = new Map([
  ['src', 4],
  ['dst', 6],
  ['solo', 10],
]);

describe('buildChangeRows', () => {
  it('collapses a transfer pair into a single from→to row', () => {
    const changes: RawChange[] = [
      // newest first; the +6 onto dst and −6 off src share transfer t1
      {
        id: 'c2',
        inventory_item_id: 'dst',
        quantity_delta: 6,
        source: 'internal_transfer',
        created_at: '2026-06-07T10:00:00Z',
        transfer_id: 't1',
      },
      {
        id: 'c1',
        inventory_item_id: 'src',
        quantity_delta: -6,
        source: 'internal_transfer',
        created_at: '2026-06-07T10:00:00Z',
        transfer_id: 't1',
      },
    ];
    const transfers: RawTransfer[] = [
      {
        id: 't1',
        display_name: 'Gloves',
        quantity: 6,
        from_room_id: 'supply',
        to_room_id: 'med',
        created_at: '2026-06-07T10:00:00Z',
      },
    ];
    const rows = buildChangeRows({ changes, transfers, itemMeta, roomNames, onHand });
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(r.kind).toBe('transfer');
    if (r.kind !== 'transfer') throw new Error('unreachable');
    expect(r).toMatchObject({
      name: 'Gloves',
      quantity: 6,
      fromRoomName: 'Supply room',
      toRoomName: 'Med room',
    });
  });

  it('keeps plain adjustments as individual rows with reconstructed balances', () => {
    const changes: RawChange[] = [
      {
        id: 'a2',
        inventory_item_id: 'solo',
        quantity_delta: -3,
        source: 'manual',
        created_at: '2026-06-07T12:00:00Z',
        transfer_id: null,
      },
      {
        id: 'a1',
        inventory_item_id: 'solo',
        quantity_delta: 5,
        source: 'purchased',
        created_at: '2026-06-07T09:00:00Z',
        transfer_id: null,
      },
    ];
    const rows = buildChangeRows({ changes, transfers: [], itemMeta, roomNames, onHand });
    expect(rows).toHaveLength(2);
    // solo on-hand is 10; newest is −3 → after 10, before 13. Older +5 → after 13, before 8.
    const newest = rows[0]!;
    if (newest.kind !== 'change') throw new Error('unreachable');
    expect(newest).toMatchObject({ after: 10, before: 13, delta: -3 });
    const older = rows[1]!;
    if (older.kind !== 'change') throw new Error('unreachable');
    expect(older).toMatchObject({ after: 13, before: 8, delta: 5 });
  });

  it('emits one transfer row even though two changes reference it, and sorts DESC', () => {
    const changes: RawChange[] = [
      {
        id: 'm',
        inventory_item_id: 'solo',
        quantity_delta: -1,
        source: 'manual',
        created_at: '2026-06-07T13:00:00Z',
        transfer_id: null,
      },
      {
        id: 'c2',
        inventory_item_id: 'dst',
        quantity_delta: 6,
        source: 'internal_transfer',
        created_at: '2026-06-07T10:00:00Z',
        transfer_id: 't1',
      },
      {
        id: 'c1',
        inventory_item_id: 'src',
        quantity_delta: -6,
        source: 'internal_transfer',
        created_at: '2026-06-07T10:00:00Z',
        transfer_id: 't1',
      },
    ];
    const transfers: RawTransfer[] = [
      {
        id: 't1',
        display_name: 'Gloves',
        quantity: 6,
        from_room_id: 'supply',
        to_room_id: 'med',
        created_at: '2026-06-07T10:00:00Z',
      },
    ];
    const rows = buildChangeRows({ changes, transfers, itemMeta, roomNames, onHand });
    expect(rows.map((r) => r.kind)).toEqual(['change', 'transfer']);
  });
});

describe('filterChangeRows', () => {
  const changes: RawChange[] = [
    {
      id: 'm',
      inventory_item_id: 'solo',
      quantity_delta: -1,
      source: 'manual',
      created_at: '2026-06-07T13:00:00Z',
      transfer_id: null,
    },
    {
      id: 'p',
      inventory_item_id: 'dst',
      quantity_delta: 5,
      source: 'purchased',
      created_at: '2026-06-07T12:00:00Z',
      transfer_id: null,
    },
    {
      id: 'c2',
      inventory_item_id: 'dst',
      quantity_delta: 6,
      source: 'internal_transfer',
      created_at: '2026-06-07T10:00:00Z',
      transfer_id: 't1',
    },
    {
      id: 'c1',
      inventory_item_id: 'src',
      quantity_delta: -6,
      source: 'internal_transfer',
      created_at: '2026-06-07T10:00:00Z',
      transfer_id: 't1',
    },
  ];
  const transfers: RawTransfer[] = [
    {
      id: 't1',
      display_name: 'Gloves',
      quantity: 6,
      from_room_id: 'supply',
      to_room_id: 'med',
      created_at: '2026-06-07T10:00:00Z',
    },
  ];
  const rows = buildChangeRows({ changes, transfers, itemMeta, roomNames, onHand });

  it('hides transfers under the Added/Removed action filters', () => {
    expect(filterChangeRows(rows, { action: 'in' }).some((r) => r.kind === 'transfer')).toBe(false);
    expect(filterChangeRows(rows, { action: 'out' }).some((r) => r.kind === 'transfer')).toBe(
      false,
    );
  });

  it('location filter matches a change by its room and a transfer by from OR to', () => {
    const med = filterChangeRows(rows, { roomId: 'med' });
    // dst-room change (purchased onto med) + the transfer (to med)
    expect(med.map((r) => r.id).sort()).toEqual(['p', 't1']);
    const supply = filterChangeRows(rows, { roomId: 'supply' });
    // solo manual (supply) + transfer (from supply)
    expect(supply.map((r) => r.id).sort()).toEqual(['m', 't1']);
  });

  it('action=transfer keeps only the collapsed transfer row (PM-155)', () => {
    const out = filterChangeRows(rows, { action: 'transfer' });
    expect(out).toHaveLength(1);
    expect(out[0]!.kind).toBe('transfer');
  });

  it('a Source filter hides transfers (transfer is a Change category now)', () => {
    const out = filterChangeRows(rows, { source: 'purchased' });
    expect(out.some((r) => r.kind === 'transfer')).toBe(false);
    expect(out.map((r) => r.id)).toEqual(['p']);
  });

  it('action=all still includes transfers', () => {
    expect(filterChangeRows(rows, { action: 'all' }).some((r) => r.kind === 'transfer')).toBe(true);
  });

  it('item search matches the display name', () => {
    expect(filterChangeRows(rows, { itemQuery: 'mask' }).map((r) => r.id)).toEqual(['m']);
  });
});

describe('groupChangeRows', () => {
  // Builds a newest-first 'change' row; `after` is the running balance after it.
  function change(o: {
    id: string;
    createdAt: string;
    delta: number;
    after: number;
    itemId?: string;
    source?: string;
  }): ChangeRow {
    return {
      kind: 'change',
      id: o.id,
      createdAt: o.createdAt,
      itemId: o.itemId ?? 'solo',
      name: 'Masks',
      delta: o.delta,
      before: o.after - o.delta,
      after: o.after,
      source: o.source ?? 'manual',
      roomId: 'supply',
    };
  }

  it('collapses a burst of same-item, same-source clicks into one N× row', () => {
    // Three +1 manual clicks seconds apart; on-hand ends at 10.
    const rows = [
      change({ id: 'g3', createdAt: '2026-06-07T13:00:10Z', delta: 1, after: 10 }),
      change({ id: 'g2', createdAt: '2026-06-07T13:00:05Z', delta: 1, after: 9 }),
      change({ id: 'g1', createdAt: '2026-06-07T13:00:00Z', delta: 1, after: 8 }),
    ];
    const out = groupChangeRows(rows);
    expect(out).toHaveLength(1);
    const r = out[0]!;
    if (r.kind !== 'change') throw new Error('unreachable');
    // Keeps the newest row's identity/time/after; net delta; before = after − net.
    expect(r).toMatchObject({ id: 'g3', count: 3, delta: 3, after: 10, before: 7 });
    expect(r.createdAt).toBe('2026-06-07T13:00:10Z');
  });

  it('does not merge across different sources', () => {
    const rows = [
      change({ id: 'b', createdAt: '2026-06-07T13:00:05Z', delta: -1, after: 9, source: 'camera' }),
      change({ id: 'a', createdAt: '2026-06-07T13:00:00Z', delta: 1, after: 10, source: 'manual' }),
    ];
    const out = groupChangeRows(rows);
    expect(out.map((r) => r.id)).toEqual(['b', 'a']);
    expect(out.every((r) => r.kind === 'change' && (r.count ?? 1) === 1)).toBe(true);
  });

  it('does not merge across different items', () => {
    const rows = [
      change({ id: 'x', createdAt: '2026-06-07T13:00:05Z', delta: 1, after: 5, itemId: 'solo' }),
      change({ id: 'y', createdAt: '2026-06-07T13:00:00Z', delta: 1, after: 7, itemId: 'dst' }),
    ];
    expect(groupChangeRows(rows)).toHaveLength(2);
  });

  it('does not merge when the gap exceeds the window', () => {
    const rows = [
      change({ id: 'late', createdAt: '2026-06-07T13:10:00Z', delta: 1, after: 11 }),
      change({ id: 'early', createdAt: '2026-06-07T13:00:00Z', delta: 1, after: 10 }),
    ];
    // 10 min apart, default window is 5 min → two rows.
    expect(groupChangeRows(rows)).toHaveLength(2);
  });

  it('never absorbs a transfer row between two same-item changes', () => {
    const transfer: ChangeRow = {
      kind: 'transfer',
      id: 't1',
      createdAt: '2026-06-07T13:00:05Z',
      name: 'Masks',
      quantity: 2,
      fromRoomId: 'supply',
      toRoomId: 'med',
      fromRoomName: 'Supply room',
      toRoomName: 'Med room',
    };
    const rows = [
      change({ id: 'after', createdAt: '2026-06-07T13:00:10Z', delta: 1, after: 10 }),
      transfer,
      change({ id: 'before', createdAt: '2026-06-07T13:00:00Z', delta: 1, after: 9 }),
    ];
    // The transfer breaks adjacency: no grouping happens.
    expect(groupChangeRows(rows).map((r) => r.id)).toEqual(['after', 't1', 'before']);
  });
});

describe('buildChangeRows — actor', () => {
  const meta = new Map<string, ItemMeta>([['m', { name: 'Masks', roomId: 'supply' }]]);
  const rooms = new Map([
    ['supply', 'Supply'],
    ['med', 'Med'],
  ]);
  const actorNames = new Map([['u1', 'Maria']]);

  it('resolves actorName from created_by via the injected map', () => {
    const rows = buildChangeRows({
      changes: [
        {
          id: 'c1',
          inventory_item_id: 'm',
          quantity_delta: 2,
          source: 'manual',
          created_at: '2026-07-01T10:00:00Z',
          transfer_id: null,
          created_by: 'u1',
        },
      ],
      transfers: [],
      itemMeta: meta,
      roomNames: rooms,
      onHand: new Map([['m', 10]]),
      actorNames,
    });
    expect(rows[0]).toMatchObject({ actorId: 'u1', actorName: 'Maria' });
  });

  it('leaves actorName null when created_by is null or unknown', () => {
    const rows = buildChangeRows({
      changes: [
        {
          id: 'c1',
          inventory_item_id: 'm',
          quantity_delta: -1,
          source: 'camera',
          created_at: '2026-07-01T10:00:00Z',
          transfer_id: null,
          created_by: null,
        },
      ],
      transfers: [],
      itemMeta: meta,
      roomNames: rooms,
      onHand: new Map([['m', 10]]),
      actorNames,
    });
    expect(rows[0]).toMatchObject({ actorId: null, actorName: null });
  });
});

describe('groupChangeRows — actor', () => {
  it('does not merge same-item same-source edits by different actors', () => {
    const base = {
      kind: 'change' as const,
      itemId: 'm',
      name: 'Masks',
      before: 0,
      after: 1,
      source: 'manual',
      roomId: 'supply',
    };
    const rows: ChangeRow[] = [
      {
        ...base,
        id: 'a',
        createdAt: '2026-07-01T10:02:00Z',
        delta: 1,
        actorId: 'u2',
        actorName: 'Sam',
      },
      {
        ...base,
        id: 'b',
        createdAt: '2026-07-01T10:01:00Z',
        delta: 1,
        actorId: 'u1',
        actorName: 'Maria',
      },
    ];
    expect(groupChangeRows(rows).map((r) => r.id)).toEqual(['a', 'b']);
  });
});

describe('filterChangeRows — actor', () => {
  const mk = (id: string, actorId: string | null): ChangeRow => ({
    kind: 'change',
    id,
    createdAt: '2026-07-01T10:00:00Z',
    itemId: 'm',
    name: 'Masks',
    delta: 1,
    before: 0,
    after: 1,
    source: 'manual',
    roomId: 'supply',
    actorId,
    actorName: actorId,
  });
  it('keeps only rows matching the actorId filter', () => {
    const rows = [mk('a', 'u1'), mk('b', 'u2'), mk('c', null)];
    expect(filterChangeRows(rows, { actorId: 'u1' }).map((r) => r.id)).toEqual(['a']);
  });
});

describe('camera rearrangement activity', () => {
  it('adds a compact informational row without creating an inventory delta', () => {
    const rows = buildChangeRows({
      changes: [],
      transfers: [],
      itemMeta: new Map(),
      roomNames: new Map([['room-1', 'Supply room']]),
      onHand: new Map(),
      cameraEvents: [
        {
          id: 'camera-event-1',
          captured_at: '2026-08-18T12:00:00Z',
          room_id: 'room-1',
          detail: 'Gloves were rearranged; the count stayed the same.',
        },
      ],
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: 'camera_info',
        name: 'Items rearranged',
        detail: 'Gloves were rearranged; the count stayed the same.',
        source: 'camera',
        roomId: 'room-1',
      }),
    ]);
  });

  it('appears under Camera/all filters but never under inventory-change actions', () => {
    const row: ChangeRow = {
      kind: 'camera_info',
      id: 'camera-event-1',
      createdAt: '2026-08-18T12:00:00Z',
      name: 'Items rearranged',
      detail: 'Gloves moved to another part of the shelf.',
      source: 'camera',
      roomId: 'room-1',
      actorId: null,
      actorName: null,
    };

    expect(filterChangeRows([row], { source: 'camera' })).toEqual([row]);
    expect(filterChangeRows([row], { itemQuery: 'gloves' })).toEqual([row]);
    expect(filterChangeRows([row], { action: 'in' })).toEqual([]);
    expect(filterChangeRows([row], { action: 'transfer' })).toEqual([]);
  });
});

describe('undo corrections (PM-451)', () => {
  const at = (m: number) => `2026-08-31T12:${String(m).padStart(2, '0')}:00Z`;

  it('links a correction to the row it reversed, both directions', () => {
    const changes: RawChange[] = [
      {
        id: 'undo-1',
        inventory_item_id: 'solo',
        quantity_delta: 2,
        source: 'correction',
        created_at: at(30),
        transfer_id: null,
        undo_of_change_id: 'cam-1',
      },
      {
        id: 'cam-1',
        inventory_item_id: 'solo',
        quantity_delta: -2,
        source: 'camera',
        created_at: at(0),
        transfer_id: null,
      },
    ];
    const rows = buildChangeRows({ changes, transfers: [], itemMeta, roomNames, onHand });
    expect(rows).toEqual([
      expect.objectContaining({ id: 'undo-1', undoOfChangeId: 'cam-1', undoneByChangeId: null }),
      expect.objectContaining({ id: 'cam-1', undoOfChangeId: null, undoneByChangeId: 'undo-1' }),
    ]);
  });

  it('never merges a correction or a reversed row into a burst', () => {
    const changes: RawChange[] = [
      {
        id: 'undo-1',
        inventory_item_id: 'solo',
        quantity_delta: 1,
        source: 'correction',
        created_at: at(3),
        transfer_id: null,
        undo_of_change_id: 'cam-2',
      },
      {
        id: 'cam-2',
        inventory_item_id: 'solo',
        quantity_delta: -1,
        source: 'camera',
        created_at: at(2),
        transfer_id: null,
      },
      {
        id: 'cam-1',
        inventory_item_id: 'solo',
        quantity_delta: -1,
        source: 'camera',
        created_at: at(1),
        transfer_id: null,
      },
    ];
    const rows = groupChangeRows(
      buildChangeRows({ changes, transfers: [], itemMeta, roomNames, onHand }),
    );
    // cam-2 is reversed, so it stays its own row instead of folding into cam-1's
    // burst — the one-to-one linkage must stay visible.
    expect(rows.map((r) => r.id)).toEqual(['undo-1', 'cam-2', 'cam-1']);
  });

  it('collects every raw change id when a camera burst folds, so undo reverses all of it', () => {
    const changes: RawChange[] = [
      {
        id: 'cam-3',
        inventory_item_id: 'solo',
        quantity_delta: -1,
        source: 'camera',
        created_at: at(2),
        transfer_id: null,
      },
      {
        id: 'cam-2',
        inventory_item_id: 'solo',
        quantity_delta: -1,
        source: 'camera',
        created_at: at(1),
        transfer_id: null,
      },
      {
        id: 'cam-1',
        inventory_item_id: 'solo',
        quantity_delta: -1,
        source: 'camera',
        created_at: at(0),
        transfer_id: null,
      },
    ];
    const rows = groupChangeRows(
      buildChangeRows({ changes, transfers: [], itemMeta, roomNames, onHand }),
    );
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    if (r.kind !== 'change') throw new Error('unreachable');
    expect(r.count).toBe(3);
    expect(r.rawChangeIds).toEqual(['cam-3', 'cam-2', 'cam-1']);
  });
});
