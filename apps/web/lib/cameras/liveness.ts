/**
 * Shared decoded-frame recency and capture health.
 *
 * A camera's `last_seen_at` is written only when a helper's monitor decoded a
 * recent real frame (see `/api/agent/heartbeat`). The camera hub and locations
 * share this window, with explicit capture failure overriding display health
 * until a newer frame proves recovery. Frame recency alone is what makes
 * a camera *claimable*: a camera nobody has seen a frame from inside this
 * window may be taken over by a helper that proves one (`/api/agent/cameras`
 * hands such cameras' config to any helper; the heartbeat moves ownership).
 *
 * Leaf module on purpose: no imports, so read layers that must not depend on
 * the camera surface can still share the constant instead of mirroring it.
 */
export const CAMERA_STALE_WINDOW_MS = 15 * 60_000;

/** True when `lastSeenAt` parses and falls inside the window before `now`. */
export function isCameraSeenRecently(
  lastSeenAt: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!lastSeenAt) return false;
  const seenAt = Date.parse(lastSeenAt);
  return Number.isFinite(seenAt) && now.getTime() - seenAt <= CAMERA_STALE_WINDOW_MS;
}

/**
 * ISO timestamp before which a `last_seen_at` counts as stale. Built for the
 * PostgREST filters (`last_seen_at.lt.<cutoff>`) so the query boundary is the
 * exact same arithmetic as `isCameraSeenRecently`.
 */
export function cameraStaleCutoff(now: Date = new Date()): string {
  return new Date(now.getTime() - CAMERA_STALE_WINDOW_MS).toISOString();
}

/** A failure in the current monitoring attempt persists until a strictly newer frame. */
export function hasCameraCaptureFailure(
  lastSeenAt: string | null | undefined,
  lastCaptureFailureAt: string | null | undefined,
  resumedAt?: string,
): boolean {
  const failedAt = lastCaptureFailureAt ? Date.parse(lastCaptureFailureAt) : NaN;
  if (!Number.isFinite(failedAt)) return false;
  // Resume preserves history. Earlier failures cannot interrupt the new attempt;
  // an invalid marker must retain Waiting for video until fresh proof is possible.
  if (
    resumedAt !== undefined &&
    (!isMonitoringResumeTimestamp(resumedAt) || failedAt <= Date.parse(resumedAt))
  )
    return false;
  const seenAt = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  return !Number.isFinite(seenAt) || failedAt >= seenAt;
}

/** The server writes ISO timestamps, never permissive Date.parse shortcuts such as "1". */
export function isMonitoringResumeTimestamp(value: string): boolean {
  const iso =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
  const match = iso.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const day = new Date(`${match[1]}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === match[1];
}

/** A resumed camera needs frame proof after the resume, without changing ownership. */
export function isCameraAwaitingResumeFrame(
  lastSeenAt: string | null | undefined,
  resumedAt: string | undefined,
): boolean {
  if (resumedAt === undefined) return false;
  if (!isMonitoringResumeTimestamp(resumedAt)) return true;
  const resumed = Date.parse(resumedAt);
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  return !Number.isFinite(resumed) || !Number.isFinite(seen) || seen <= resumed;
}

/** Display health only; neither interruption nor resume changes the ownership window. */
export function hasUsableCameraVideo(
  lastSeenAt: string | null | undefined,
  lastCaptureFailureAt: string | null | undefined,
  now: Date = new Date(),
  resumedAt?: string,
): boolean {
  return (
    isCameraSeenRecently(lastSeenAt, now) &&
    !hasCameraCaptureFailure(lastSeenAt, lastCaptureFailureAt, resumedAt) &&
    !isCameraAwaitingResumeFrame(lastSeenAt, resumedAt)
  );
}
