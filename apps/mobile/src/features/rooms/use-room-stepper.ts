import { useRef, useState } from 'react';

export type RoomStepperAdvance = 'advanced' | 'finished' | 'ignored';

export type RoomStepper<T> = Readonly<{
  /** The room on screen; null while the rooms are still loading or the list is empty. */
  room: T | null;
  roomIndex: number;
  isLastRoom: boolean;
  /**
   * Moves to the next room, or reports `finished` from the last one (and from
   * a list that never loaded — there is nothing to walk). `ignored` means an
   * advance has already fired from this room: a slow save resolving AFTER the
   * person tapped skip would otherwise advance a second time, skipping the
   * next room entirely or finishing early.
   */
  advance: () => RoomStepperAdvance;
  /**
   * Re-arms the guard on the current room. A consumer that REFUSES a finish
   * (onboarding blocks finishing with zero items) calls this so the person
   * can try again from the same room.
   */
  reset: () => void;
}>;

/**
 * The room-by-room walk the onboarding items step introduced, as a hook so
 * every "do this per room" screen (onboarding capture, the recount) shares one
 * state machine and one double-advance guard.
 */
export function useRoomStepper<T>(rooms: readonly T[] | null): RoomStepper<T> {
  const [roomIndex, setRoomIndex] = useState(0);
  // The room index an advance has already fired from.
  const advancedFrom = useRef<number | null>(null);
  const isLastRoom = rooms !== null && roomIndex === rooms.length - 1;

  function advance(): RoomStepperAdvance {
    if (advancedFrom.current === roomIndex) return 'ignored';
    advancedFrom.current = roomIndex;
    if (rooms === null || isLastRoom) return 'finished';
    setRoomIndex((index) => index + 1);
    return 'advanced';
  }

  function reset() {
    advancedFrom.current = null;
  }

  return {
    room: rooms !== null ? (rooms[roomIndex] ?? null) : null,
    roomIndex,
    isLastRoom,
    advance,
    reset,
  };
}
