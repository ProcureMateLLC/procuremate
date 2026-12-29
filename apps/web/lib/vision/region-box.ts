/** A finite counting rectangle in normalized 0..1000 image coordinates. */
export type RegionBox = readonly [number, number, number, number];

export function normalizeRegionBox(value: unknown): RegionBox | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const numbers = value.map((entry) =>
    typeof entry === 'number' ? entry : typeof entry === 'string' ? Number(entry) : Number.NaN,
  );
  if (numbers.some((entry) => !Number.isFinite(entry))) return null;
  const x1 = clamp(numbers[0] ?? 0, 0, 1000);
  const y1 = clamp(numbers[1] ?? 0, 0, 1000);
  const x2 = clamp(numbers[2] ?? 0, 0, 1000);
  const y2 = clamp(numbers[3] ?? 0, 0, 1000);
  if (x2 <= x1 || y2 <= y1) return null;
  return [x1, y1, x2, y2];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
