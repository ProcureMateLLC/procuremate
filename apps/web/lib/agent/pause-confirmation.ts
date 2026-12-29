export const PAUSE_CONFIRM_MIN_DELAY_MS = 45_000;

/** An omitted active list is no evidence that the owning Helper stopped watching. */
export function pausedCamerasToConfirm(
  paused: readonly { id: string; pausedAt: string | null }[],
  activeIds: readonly string[] | undefined,
  failedIds: readonly string[] | undefined,
  heartbeatAt: Date,
): string[] {
  if (activeIds === undefined) return [];
  const watchingOrFailed = new Set([...activeIds, ...(failedIds ?? [])]);
  const cutoff = heartbeatAt.getTime() - PAUSE_CONFIRM_MIN_DELAY_MS;
  return paused
    .filter(
      (camera) =>
        !watchingOrFailed.has(camera.id) &&
        (camera.pausedAt === null || Date.parse(camera.pausedAt) <= cutoff),
    )
    .map((camera) => camera.id);
}
