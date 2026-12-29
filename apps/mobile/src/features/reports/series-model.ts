type SeriesPoint = Readonly<{
  value: number;
  x: number;
  y: number;
}>;

export type SeriesModel = Readonly<{
  points: SeriesPoint[];
  min: number;
  max: number;
}>;

export function buildSeriesModel(series: readonly number[], height: number): SeriesModel {
  if (series.length === 0) return { points: [], min: 0, max: 0 };
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min;
  return {
    min,
    max,
    points: series.map((value, index) => ({
      value,
      x: series.length === 1 ? 0 : index / (series.length - 1),
      y: span === 0 ? height / 2 : height - ((value - min) / span) * height,
    })),
  };
}
