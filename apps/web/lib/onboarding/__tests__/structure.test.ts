import { describe, it, expect } from 'vitest';
import { applyPendingRooms, buildConfirmBuildings, roomLabel } from '../structure';

describe('roomLabel', () => {
  const north = { id: 'r1', name: 'Main supply area', buildingName: 'North wing' };
  const south = { id: 'r2', name: 'Main supply area', buildingName: 'South wing' };

  it('names the building when the rooms span more than one', () => {
    expect(roomLabel(north, [north, south])).toBe('Main supply area · North wing');
    expect(roomLabel(south, [north, south])).toBe('Main supply area · South wing');
  });

  it('shows the room alone in a one-building workspace', () => {
    const dry = { id: 'r3', name: 'Dry storage', buildingName: 'Main Street Bagels' };
    expect(roomLabel(dry, [dry])).toBe('Dry storage');
  });

  it('shows the room alone when its building is unknown', () => {
    const pantry = { id: 'r4', name: 'Pantry' };
    expect(roomLabel(pantry, [north, south, pantry])).toBe('Pantry');
  });
});

describe('applyPendingRooms', () => {
  it('adds a typed name to a building that had no room', () => {
    expect(applyPendingRooms({}, { b1: ' Bagel case ' }, false)).toEqual({ b1: ['Bagel case'] });
  });

  it('in the one-area flow, a typed name replaces the picked area like Add does', () => {
    expect(applyPendingRooms({ b1: ['Dry storage'] }, { b1: 'Bagel case' }, false)).toEqual({
      b1: ['Bagel case'],
    });
  });

  it('in the multi-building flow, a typed name joins the picked rooms', () => {
    expect(
      applyPendingRooms(
        { b1: ['Central supply'], b2: [] },
        { b1: 'Linen cart', b2: 'Annex closet' },
        true,
      ),
    ).toEqual({ b1: ['Central supply', 'Linen cart'], b2: ['Annex closet'] });
  });

  it('ignores blank text and a name the building already has', () => {
    const rooms = { b1: ['Freezer'] };
    expect(applyPendingRooms(rooms, { b1: 'freezer', b2: '   ' }, true)).toEqual({
      b1: ['Freezer'],
    });
  });

  it('never changes the lists it was given', () => {
    const rooms = { b1: ['Freezer'] };
    applyPendingRooms(rooms, { b1: 'Walk-in cooler' }, true);
    expect(rooms).toEqual({ b1: ['Freezer'] });
  });
});

describe('buildConfirmBuildings', () => {
  it('sends the picked rooms for each building by name', () => {
    expect(
      buildConfirmBuildings(
        [
          { id: 'b1', name: 'Main Street Bagels' },
          { id: 'b2', name: 'Annex' },
        ],
        { b1: ['Dry storage'], b2: ['Walk-in cooler', 'Freezer'] },
        'Main area',
      ),
    ).toEqual([
      { name: 'Main Street Bagels', rooms: ['Dry storage'] },
      { name: 'Annex', rooms: ['Walk-in cooler', 'Freezer'] },
    ]);
  });

  it('gives a building with no rooms the neutral default area', () => {
    expect(
      buildConfirmBuildings(
        [
          { id: 'b1', name: 'North wing' },
          { id: 'b2', name: 'South wing' },
        ],
        { b1: ['Central supply'] },
        'Main supply area',
      ),
    ).toEqual([
      { name: 'North wing', rooms: ['Central supply'] },
      { name: 'South wing', rooms: ['Main supply area'] },
    ]);
  });

  it('treats an empty or whitespace-only room list as no rooms', () => {
    expect(
      buildConfirmBuildings([{ id: 'b1', name: 'Shop' }], { b1: ['  '] }, 'Main area'),
    ).toEqual([{ name: 'Shop', rooms: ['Main area'] }]);
  });

  it('trims building and room names', () => {
    expect(
      buildConfirmBuildings([{ id: 'b1', name: '  Shop ' }], { b1: [' Back stock '] }, 'Main area'),
    ).toEqual([{ name: 'Shop', rooms: ['Back stock'] }]);
  });

  it('ignores rooms for a building id that is no longer in the list', () => {
    expect(
      buildConfirmBuildings([{ id: 'b1', name: 'Shop' }], { gone: ['Freezer'] }, 'Main area'),
    ).toEqual([{ name: 'Shop', rooms: ['Main area'] }]);
  });
});
