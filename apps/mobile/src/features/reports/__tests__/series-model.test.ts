import { buildSeriesModel } from '../series-model';

it('returns a truthful empty model', () => {
  expect(buildSeriesModel([], 120)).toEqual({ points: [], min: 0, max: 0 });
});

it('centers a single data point without dividing by zero', () => {
  expect(buildSeriesModel([7], 120)).toEqual({
    min: 7,
    max: 7,
    points: [{ value: 7, x: 0, y: 60 }],
  });
});

it('keeps all-zero coordinates finite and centered', () => {
  const model = buildSeriesModel([0, 0, 0], 120);

  expect(model.points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))).toBe(
    true,
  );
  expect(model.points.map((point) => point.y)).toEqual([60, 60, 60]);
});

it('normalizes a changing series from oldest to newest', () => {
  expect(buildSeriesModel([10, 30, 20], 100)).toEqual({
    min: 10,
    max: 30,
    points: [
      { value: 10, x: 0, y: 100 },
      { value: 30, x: 0.5, y: 0 },
      { value: 20, x: 1, y: 50 },
    ],
  });
});
