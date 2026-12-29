import { parseRecountTarget } from '../route-params';

const ROOM = '44444444-4444-4444-8444-444444444444';

it('walks the whole plan when no room is named', () => {
  expect(parseRecountTarget(undefined)).toEqual({ kind: 'plan' });
  expect(parseRecountTarget('')).toEqual({ kind: 'plan' });
});

it('counts one room when its id is named', () => {
  expect(parseRecountTarget(ROOM)).toEqual({ kind: 'room', roomId: ROOM });
});

it('keeps a bad room param as a single missing room rather than widening to every room', () => {
  expect(parseRecountTarget('not-a-room')).toEqual({ kind: 'room', roomId: null });
  expect(parseRecountTarget([ROOM, ROOM])).toEqual({ kind: 'room', roomId: null });
});
