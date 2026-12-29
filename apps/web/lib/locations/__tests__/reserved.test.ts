import { describe, it, expect } from 'vitest';
import { isReservedRoomName, reservedRoomKind } from '../reserved';

describe('isReservedRoomName', () => {
  it('matches the reserved system rooms case- and space-insensitively', () => {
    for (const n of ['Unassigned', 'unassigned', '  UNASSIGNED  ', 'Receiving', 'receiving']) {
      expect(isReservedRoomName(n)).toBe(true);
    }
  });

  it('is false for real rooms', () => {
    for (const n of ['Pantry', 'Med Room', 'Receiving Dock', 'Storage', '']) {
      expect(isReservedRoomName(n)).toBe(false);
    }
  });

  it('returns the exact server-side reserved room kind', () => {
    expect(reservedRoomKind('  UNASSIGNED ')).toBe('unassigned');
    expect(reservedRoomKind(' Receiving ')).toBe('receiving');
    expect(reservedRoomKind('Receiving Dock')).toBeNull();
    expect(reservedRoomKind('Pantry')).toBeNull();
  });
});
