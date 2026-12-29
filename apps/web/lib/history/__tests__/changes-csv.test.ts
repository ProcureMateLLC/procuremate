import { describe, it, expect } from 'vitest';
import { changeRowsToCsv, CHANGE_CSV_HEADERS } from '../changes-csv';
import { escapeCsvCell, toCsvText } from '@/lib/export/download-csv';
import type { ChangeRow } from '../changes';

const rooms = new Map([
  ['r1', 'Supply room'],
  ['r2', 'Front desk'],
]);

const change = (over: Partial<Extract<ChangeRow, { kind: 'change' }>> = {}): ChangeRow => ({
  id: 'c1',
  createdAt: '2026-07-01T10:00:00Z',
  kind: 'change',
  itemId: 'i1',
  name: 'Gloves',
  delta: -3,
  before: 10,
  after: 7,
  source: 'manual',
  roomId: 'r1',
  actorName: 'Alex',
  ...over,
});

describe('changeRowsToCsv', () => {
  it('exports a stock change with its resolved room and balance', () => {
    expect(changeRowsToCsv([change()], rooms)).toEqual([
      ['2026-07-01T10:00:00Z', 'Change', 'Gloves', -3, 7, '', 'Supply room', 'manual', 'Alex'],
    ]);
  });

  it('marks a grouped run so the export does not look like it dropped rows', () => {
    const [row] = changeRowsToCsv([change({ count: 4 })], rooms);
    expect(row![1]).toBe('Change (4×)');
  });

  it('exports a transfer with both rooms', () => {
    const transfer: ChangeRow = {
      id: 't1',
      createdAt: '2026-07-02T09:00:00Z',
      kind: 'transfer',
      name: 'Wipes',
      quantity: 5,
      fromRoomId: 'r1',
      toRoomId: 'r2',
      fromRoomName: 'Supply room',
      toRoomName: 'Front desk',
      actorName: 'Sam',
    };
    expect(changeRowsToCsv([transfer], rooms)).toEqual([
      [
        '2026-07-02T09:00:00Z',
        'Move',
        'Wipes',
        5,
        '',
        'Supply room',
        'Front desk',
        'transfer',
        'Sam',
      ],
    ]);
  });

  it('exports a camera rearrangement as informational activity', () => {
    const cameraInfo: ChangeRow = {
      id: 'cam-1',
      createdAt: '2026-08-18T12:00:00Z',
      kind: 'camera_info',
      name: 'Items rearranged',
      detail: 'Gloves moved within the shelf.',
      source: 'camera',
      roomId: 'r1',
      actorId: null,
      actorName: null,
    };
    expect(changeRowsToCsv([cameraInfo], rooms)).toEqual([
      [
        '2026-08-18T12:00:00Z',
        'Rearranged',
        'Items rearranged',
        0,
        '',
        '',
        'Supply room',
        'camera',
        '',
      ],
    ]);
  });

  it('leaves blanks rather than "undefined" for missing actor/room/source', () => {
    const [row] = changeRowsToCsv([change({ actorName: null, roomId: null, source: null })], rooms);
    expect(row).toEqual(['2026-07-01T10:00:00Z', 'Change', 'Gloves', -3, 7, '', '', '', '']);
  });

  it('exports exactly the rows handed to it, in order', () => {
    // The whole point: the file is the on-screen list, not a re-query.
    const rows = changeRowsToCsv(
      [change({ id: 'a', name: 'A' }), change({ id: 'b', name: 'B' })],
      rooms,
    );
    expect(rows.map((r) => r[2])).toEqual(['A', 'B']);
  });

  it('neutralizes a formula-injection attempt in a user-controlled name', () => {
    const [row] = changeRowsToCsv([change({ name: '=cmd|calc' })], rooms);
    expect(escapeCsvCell(row![2] as string)).toBe("'=cmd|calc");
  });

  it('produces a header row matching the record width', () => {
    const [row] = changeRowsToCsv([change()], rooms);
    expect(row!.length).toBe(CHANGE_CSV_HEADERS.length);
    expect(toCsvText([...CHANGE_CSV_HEADERS], [row!]).split('\r\n')).toHaveLength(2);
  });
});
