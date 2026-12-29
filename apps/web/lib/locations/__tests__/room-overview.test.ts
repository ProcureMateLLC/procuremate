import { describe, expect, it } from 'vitest';
import { describeRoomStock, type RoomRowData } from '../room-overview';

const room: RoomRowData = {
  id: 'r1',
  name: 'Supply',
  buildingName: 'Main',
  itemCount: 4,
  critCount: 0,
  moveCount: 0,
  lowCount: 0,
  parSet: 4,
  parTotal: 4,
  cameraLive: false,
  cameraLastSeenAt: null,
  lastActivity: null,
};

describe('describeRoomStock', () => {
  it('preserves the existing engine-derived critical, move, low priority', () => {
    expect(describeRoomStock({ ...room, critCount: 1, moveCount: 2, lowCount: 1 })).toMatchObject({
      severity: 'crit',
      label: '1 critical item',
      needsAttention: true,
    });
    expect(describeRoomStock({ ...room, moveCount: 2, lowCount: 1 })).toMatchObject({
      severity: 'move',
      label: '2 items to move',
      needsAttention: true,
    });
    expect(describeRoomStock({ ...room, lowCount: 1 })).toMatchObject({
      severity: 'low',
      label: '1 low item',
      needsAttention: true,
    });
  });
  it('does not claim empty or unmeasured rooms are fully stocked', () => {
    expect(describeRoomStock({ ...room, itemCount: 0, parSet: 0, parTotal: 0 })).toMatchObject({
      severity: 'no_target',
      label: 'No items yet',
      needsAttention: false,
    });
    expect(describeRoomStock({ ...room, parSet: 0 })).toMatchObject({
      severity: 'no_target',
      label: 'No targets set',
      needsAttention: false,
    });
    expect(describeRoomStock({ ...room, parSet: 2 })).toMatchObject({
      severity: 'no_target',
      label: 'Some targets missing',
      needsAttention: false,
    });
    expect(describeRoomStock(room)).toMatchObject({
      severity: 'ok',
      label: 'Fully stocked',
      needsAttention: false,
    });
  });
  it('keeps an actual shortage visible even if other items have no targets', () => {
    expect(describeRoomStock({ ...room, parSet: 1, critCount: 1 }).severity).toBe('crit');
  });
});
