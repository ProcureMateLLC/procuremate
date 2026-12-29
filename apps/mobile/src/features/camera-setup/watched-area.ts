import { watchedAreaSchema, type WatchedArea } from '../../lib/api/phone-camera-setup';

export type Point = Readonly<{ x: number; y: number }>;
const clamp = (value: number) => Math.max(0, Math.min(1, value));

/** Gesture coordinates refer to the displayed image rectangle, never letterbox space. */
export function watchedAreaFromPoints(start: Point, end: Point): WatchedArea | null {
  const x = Math.min(clamp(start.x), clamp(end.x));
  const y = Math.min(clamp(start.y), clamp(end.y));
  const box = {
    x,
    y,
    width: Math.max(clamp(start.x), clamp(end.x)) - x,
    height: Math.max(clamp(start.y), clamp(end.y)) - y,
  };
  const result = watchedAreaSchema.safeParse(box);
  return result.success ? result.data : null;
}
