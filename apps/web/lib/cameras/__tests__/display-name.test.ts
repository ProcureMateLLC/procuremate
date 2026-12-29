import { describe, expect, it } from 'vitest';
import { cameraDisplayName } from '../display-name';

describe('cameraDisplayName', () => {
  it('numbers by creation time regardless of query order and follows renames', () => {
    const first = { id: 'z', created_at: '2026-09-01' };
    const second = { id: 'a', created_at: '2026-09-02' };
    const room = { name: 'Supply Room', cameras: [second, first] };
    expect(cameraDisplayName(room, first.id)).toBe('Supply Room 1');
    expect(cameraDisplayName(room, second.id)).toBe('Supply Room 2');
    room.name = 'Pantry';
    expect(cameraDisplayName(room, second.id)).toBe('Pantry 2');
    room.cameras = [second];
    expect(cameraDisplayName(room, second.id)).toBe('Pantry');
  });

  it('breaks creation-time ties by persisted ID', () => {
    const room = { name: 'Pantry', cameras: [{ id: 'b' }, { id: 'a' }] };
    expect(cameraDisplayName(room, 'a')).toBe('Pantry 1');
    expect(cameraDisplayName(room, 'b')).toBe('Pantry 2');
  });
  it('follows a room rename without a saved camera label', () => {
    const room = { name: 'Supply Room' };
    expect(cameraDisplayName(room)).toBe('Supply Room');
    room.name = 'Pantry';
    expect(cameraDisplayName(room)).toBe('Pantry');
  });

  it.each([null, undefined, { name: ' ' }, { name: 'Unassigned' }])(
    'uses a temporary label for missing assignments: %j',
    (room) => expect(cameraDisplayName(room)).toBe('Unassigned camera'),
  );
});
