import { describe, it, expect } from 'vitest';
import { groupRoomsForPicker } from '../qr-picker';

const buildings = [
  { id: 'b1', name: 'Main House' },
  { id: 'b2', name: 'Annex' },
];

describe('groupRoomsForPicker', () => {
  it('groups rooms under their building, preserving input order', () => {
    const rooms = [
      { id: 'r1', name: 'Supply', buildingId: 'b1' },
      { id: 'r2', name: 'Kitchen', buildingId: 'b1' },
      { id: 'r3', name: 'Storage', buildingId: 'b2' },
    ];
    expect(groupRoomsForPicker(rooms, buildings)).toEqual([
      {
        id: 'b1',
        name: 'Main House',
        rooms: [
          { id: 'r1', name: 'Supply' },
          { id: 'r2', name: 'Kitchen' },
        ],
      },
      { id: 'b2', name: 'Annex', rooms: [{ id: 'r3', name: 'Storage' }] },
    ]);
  });

  it.each(['unassigned', 'Receiving', ' RECEIVING '])(
    'drops the reserved %j room the QR route refuses (case-insensitive)',
    (name) => {
      const rooms = [
        { id: 'r1', name: 'Supply', buildingId: 'b1' },
        { id: 'r2', name, buildingId: 'b1' },
      ];
      const result = groupRoomsForPicker(rooms, buildings);
      expect(result).toEqual([
        { id: 'b1', name: 'Main House', rooms: [{ id: 'r1', name: 'Supply' }] },
      ]);
    },
  );

  it('drops buildings with no remaining rooms', () => {
    const rooms = [{ id: 'r1', name: 'Supply', buildingId: 'b1' }];
    const result = groupRoomsForPicker(rooms, buildings);
    expect(result.map((b) => b.id)).toEqual(['b1']);
  });

  it('drops rooms whose buildingId matches no building', () => {
    const rooms = [
      { id: 'r1', name: 'Supply', buildingId: 'b1' },
      { id: 'rX', name: 'Ghost', buildingId: 'nope' },
    ];
    const result = groupRoomsForPicker(rooms, buildings);
    expect(result).toEqual([
      { id: 'b1', name: 'Main House', rooms: [{ id: 'r1', name: 'Supply' }] },
    ]);
  });

  it('returns an empty array when there are no real rooms', () => {
    expect(groupRoomsForPicker([], buildings)).toEqual([]);
  });
});
