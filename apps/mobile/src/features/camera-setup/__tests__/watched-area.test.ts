import { watchedAreaFromPoints } from '../watched-area';

test('drawing in either direction selects the same normalized image area', () => {
  const start = { x: 0.2, y: 0.1 };
  const end = { x: 0.7, y: 0.8 };
  expect(watchedAreaFromPoints(start, end)).toEqual(watchedAreaFromPoints(end, start));
  expect(watchedAreaFromPoints(start, end)?.width).toBeCloseTo(0.5);
});
test('small gestures, entire-frame boxes and nonfinite coordinates abstain', () => {
  expect(watchedAreaFromPoints({ x: 0, y: 0 }, { x: 0.01, y: 0.01 })).toBeNull();
  expect(watchedAreaFromPoints({ x: 0, y: 0 }, { x: 1, y: 1 })).toBeNull();
  expect(watchedAreaFromPoints({ x: NaN, y: 0 }, { x: 1, y: 1 })).toBeNull();
});
test('a drag beyond the image edge cannot include space outside it', () => {
  expect(watchedAreaFromPoints({ x: 0.5, y: 0.5 }, { x: 2, y: 2 })).toEqual({
    x: 0.5,
    y: 0.5,
    width: 0.5,
    height: 0.5,
  });
});
