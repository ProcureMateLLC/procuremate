import { describe, it, expect } from 'vitest';
import { buildPickList, type RawPickRow } from '@/lib/requests/pick-list';

function row(over: Partial<RawPickRow>): RawPickRow {
  return {
    requestId: 'r1',
    productName: 'Gloves',
    quantity: 12,
    requestedByName: 'Alex',
    toRoomId: 'room-a',
    roomName: 'Room A',
    buildingName: 'Main',
    status: 'approved',
    requestedAt: '2026-07-20T10:00:00Z',
    ...over,
  };
}

describe('buildPickList', () => {
  it('groups by destination room and counts what is still to send', () => {
    const groups = buildPickList([
      row({ requestId: 'a', toRoomId: 'room-a', roomName: 'Room A' }),
      row({ requestId: 'b', toRoomId: 'room-a', roomName: 'Room A', status: 'in_transit' }),
      row({ requestId: 'c', toRoomId: 'room-b', roomName: 'Room B' }),
    ]);
    expect(groups).toHaveLength(2);
    const roomA = groups.find((g) => g.toRoomId === 'room-a')!;
    expect(roomA.lines).toHaveLength(2);
    expect(roomA.toSend).toBe(1); // one approved, one already in transit
  });

  it('leads with rooms that still have something to pack', () => {
    const groups = buildPickList([
      row({
        requestId: 'sent',
        toRoomId: 'room-done',
        roomName: 'Done Room',
        status: 'in_transit',
      }),
      row({ requestId: 'todo', toRoomId: 'room-todo', roomName: 'Todo Room', status: 'approved' }),
    ]);
    expect(groups[0]!.toRoomId).toBe('room-todo');
  });

  it('within a room, still-to-send leads and the longest wait is on top', () => {
    const groups = buildPickList([
      row({ requestId: 'old-sent', status: 'in_transit', requestedAt: '2026-07-01T00:00:00Z' }),
      row({ requestId: 'new-todo', status: 'approved', requestedAt: '2026-07-20T00:00:00Z' }),
      row({ requestId: 'old-todo', status: 'approved', requestedAt: '2026-07-02T00:00:00Z' }),
    ]);
    const ids = groups[0]!.lines.map((l) => l.requestId);
    expect(ids).toEqual(['old-todo', 'new-todo', 'old-sent']);
  });

  it('falls back to "Someone" when the asker left no name', () => {
    const [g] = buildPickList([row({ requestedByName: null })]);
    expect(g!.lines[0]!.requestedBy).toBe('Someone');
  });
});
