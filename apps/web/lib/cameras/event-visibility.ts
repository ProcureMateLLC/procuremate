import { getEnv } from '@/lib/env';

/**
 * PostgREST filters that keep crash-left provisional webcam rows out of user
 * surfaces. These define "the event completed" for HISTORY/PREVIEW surfaces
 * only — reviewability is stricter (photo-backed + inside retention; see
 * `evidenceRetentionCutoffIso`), so review reads must not reach for these.
 */
export const COMPLETED_CAMERA_EVENT_FILTER =
  'ai_raw_response.not.is.null,detections.not.is.null,snapshot_url.not.is.null';

export const VISIBLE_CAMERA_EVENT_FILTER = `status.neq.needs_review,${COMPLETED_CAMERA_EVENT_FILTER}`;

/**
 * How long camera evidence images are kept, in days. Reads the same env var
 * the prune-archived-images cron uses; getEnv() falls back to the raw
 * (unvalidated) process.env outside production, where the var may be unset —
 * mirror the schema default there.
 */
export function snapshotRetentionDays(): number {
  return Number(getEnv().SNAPSHOT_RETENTION_DAYS) || 30;
}

/**
 * Oldest `created_at` a detection row may have and still be offered for
 * review. Mirrors prune-archived-images, which deletes snapshot-bucket objects
 * after SNAPSHOT_RETENTION_DAYS: past that age the stored photo is gone (and
 * its signed URL expired), and a review item without its photo must never
 * surface (PM-457). Applies to BOTH camera paths — `camera_events` snapshots
 * and `inference_results` thumbnails live in the same pruned bucket.
 *
 * Filter on the server-set `created_at`, never on agent/client-supplied
 * `triggered_at`/`captured_at`: the pruner deletes by object age, which tracks
 * row creation, and a skewed client clock must not make a fresh photo-backed
 * event invisible (or keep a pruned one "reviewable").
 *
 * Every reviewable read pairs this with a non-null check on its evidence
 * column so the queue, the camera-hub badge, the digest, and the push counts
 * all agree.
 */
export function evidenceRetentionCutoffIso(now: number = Date.now()): string {
  return new Date(now - snapshotRetentionDays() * 24 * 60 * 60 * 1000).toISOString();
}
