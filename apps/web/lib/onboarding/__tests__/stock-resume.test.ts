import { describe, expect, it } from 'vitest';
import { buildStockResume, STOCK_RESUME_LIMIT } from '../stock-resume';

const buildings = [
  { id: 'b1', name: 'Main building' },
  { id: 'b2', name: 'Annex' },
];

function room(id: string, name: string, buildingId: string | null = 'b1') {
  return { id, name, buildingId };
}

describe('buildStockResume', () => {
  it('lists only rooms with no active items, each with a room-scoped add link', () => {
    const resume = buildStockResume({
      rooms: [room('r1', 'Kitchen'), room('r2', 'Pantry'), room('r3', 'Laundry')],
      buildings: buildings.slice(0, 1),
      stockedRoomIds: new Set(['r2']),
      cameraRoomIds: new Set(),
    });
    expect(resume.rows.map((r) => r.roomName)).toEqual(['Kitchen', 'Laundry']);
    expect(resume.rows[0]?.href).toBe('/locations/r1?action=snap');
    expect(resume.total).toBe(2);
  });

  it('never lists the reserved Unassigned or Receiving rooms', () => {
    const resume = buildStockResume({
      rooms: [room('u', 'Unassigned'), room('rc', 'Receiving'), room('r1', 'Kitchen')],
      buildings,
      stockedRoomIds: new Set(),
      cameraRoomIds: new Set(),
    });
    expect(resume.rows.map((r) => r.roomName)).toEqual(['Kitchen']);
  });

  it('flags a room whose camera has no item list to match', () => {
    const resume = buildStockResume({
      rooms: [room('r1', 'Kitchen'), room('r2', 'Pantry')],
      buildings,
      stockedRoomIds: new Set(),
      cameraRoomIds: new Set(['r2']),
    });
    expect(resume.rows.map((r) => [r.roomName, r.hasCamera])).toEqual([
      ['Kitchen', false],
      ['Pantry', true],
    ]);
  });

  it('groups by building in building order and keeps the room order within each', () => {
    const resume = buildStockResume({
      rooms: [
        room('a1', 'Office', 'b2'),
        room('m1', 'Kitchen', 'b1'),
        room('x1', 'Shed', null),
        room('a2', 'Attic', 'b2'),
        room('m2', 'Pantry', 'b1'),
      ],
      buildings,
      stockedRoomIds: new Set(),
      cameraRoomIds: new Set(),
    });
    expect(resume.rows.map((r) => r.roomName)).toEqual([
      'Kitchen',
      'Pantry',
      'Office',
      'Attic',
      'Shed',
    ]);
    expect(resume.rows.map((r) => r.buildingName)).toEqual([
      'Main building',
      'Main building',
      'Annex',
      'Annex',
      null,
    ]);
    expect(resume.showBuilding).toBe(true);
  });

  it('names the building only when there is more than one', () => {
    const resume = buildStockResume({
      rooms: [room('r1', 'Kitchen')],
      buildings: buildings.slice(0, 1),
      stockedRoomIds: new Set(),
      cameraRoomIds: new Set(),
    });
    expect(resume.showBuilding).toBe(false);
  });

  it(`shows at most ${STOCK_RESUME_LIMIT} rooms and counts the rest`, () => {
    const rooms = Array.from({ length: 8 }, (_, i) => room(`r${i}`, `Room ${i}`));
    const resume = buildStockResume({
      rooms,
      buildings,
      stockedRoomIds: new Set(),
      cameraRoomIds: new Set(),
    });
    expect(resume.rows).toHaveLength(STOCK_RESUME_LIMIT);
    expect(resume.total).toBe(8);
  });

  it('is empty when every room has items', () => {
    const resume = buildStockResume({
      rooms: [room('r1', 'Kitchen')],
      buildings,
      stockedRoomIds: new Set(['r1']),
      cameraRoomIds: new Set(['r1']),
    });
    expect(resume).toEqual({ rows: [], total: 0, showBuilding: true });
  });
});
