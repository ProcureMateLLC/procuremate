import { act, renderHook } from '@testing-library/react-native';

import { useRoomStepper } from '../use-room-stepper';

const rooms = [
  { id: 'room-1', name: 'Pantry' },
  { id: 'room-2', name: 'Supply' },
  { id: 'room-3', name: 'Closet' },
] as const;

it('starts on the first room and walks forward one room per advance', async () => {
  const { result } = await renderHook(() => useRoomStepper(rooms));

  expect(result.current.room).toEqual(rooms[0]);
  expect(result.current.roomIndex).toBe(0);
  expect(result.current.isLastRoom).toBe(false);

  let step: string | undefined;
  await act(async () => {
    step = result.current.advance();
  });
  expect(step).toBe('advanced');
  expect(result.current.room).toEqual(rooms[1]);
  expect(result.current.roomIndex).toBe(1);
});

it('ignores a second advance from the same room until the index moves', async () => {
  const { result } = await renderHook(() => useRoomStepper(rooms));
  let first: string | undefined;
  let second: string | undefined;
  await act(async () => {
    first = result.current.advance();
    // The state update has not flushed yet — this is the slow-save-then-skip
    // race the onboarding guard exists for. The second call must be a no-op.
    second = result.current.advance();
  });

  expect(first).toBe('advanced');
  expect(second).toBe('ignored');
  expect(result.current.roomIndex).toBe(1);

  let third: string | undefined;
  await act(async () => {
    third = result.current.advance();
  });
  expect(third).toBe('advanced');
  expect(result.current.roomIndex).toBe(2);
});

it('reports the walk finished on the last room and stays there', async () => {
  const { result } = await renderHook(() => useRoomStepper(rooms));
  await act(async () => {
    result.current.advance();
  });
  await act(async () => {
    result.current.advance();
  });
  expect(result.current.isLastRoom).toBe(true);

  let step: string | undefined;
  let again: string | undefined;
  await act(async () => {
    step = result.current.advance();
    // A finish is guarded like any other advance: nobody finishes twice.
    again = result.current.advance();
  });
  expect(step).toBe('finished');
  expect(again).toBe('ignored');
  expect(result.current.roomIndex).toBe(2);
  expect(result.current.room).toEqual(rooms[2]);
});

it('lets a refused finish re-arm the guard so the same room can advance again', async () => {
  const { result } = await renderHook(() => useRoomStepper([rooms[0]]));
  expect(result.current.isLastRoom).toBe(true);

  const steps: string[] = [];
  await act(async () => {
    steps.push(result.current.advance());
    steps.push(result.current.advance());
    result.current.reset();
    steps.push(result.current.advance());
  });
  expect(steps).toEqual(['finished', 'ignored', 'finished']);
});

it('treats rooms that never loaded as a walk with nothing to step through', async () => {
  const { result } = await renderHook(() => useRoomStepper<{ id: string }>(null));

  expect(result.current.room).toBeNull();
  expect(result.current.isLastRoom).toBe(false);
  let step: string | undefined;
  await act(async () => {
    step = result.current.advance();
  });
  expect(step).toBe('finished');
});
