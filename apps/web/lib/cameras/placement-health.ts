/**
 * Whether a watching camera's placement lets it count reaches, from WS12's
 * hourly per-camera counters (`camera_placement_summary`). Pure and
 * Supabase-free. Older Helpers send no counters, so their cameras never warn.
 * Thresholds are named constants (WS11-D1 a); a warning still counts as
 * watching (WS11-D7 a).
 */

export type PlacementIssue = 'view_moved' | 'hands_not_counted' | 'no_hands';

/** One `camera_placement_summary` row, camel-cased. */
export interface PlacementSummary {
  cameraId: string;
  monitoredSeconds: number;
  windowsInsidePalm: number;
  windowsRejected: number;
  reachesSent: number;
  sceneChecksMoved: number;
  sceneChecksSteady: number;
}

export const PLACEMENT_LOOKBACK_DAYS = 7;
export const SCENE_LOOKBACK_HOURS = 2;
/** Four watched hours with at least 20 hand windows rejected and no reach sent. */
export const HANDS_NOT_COUNTED_MIN_SECONDS = 14_400;
export const HANDS_NOT_COUNTED_MIN_REJECTED_WINDOWS = 20;
/** A full watched day without a single palm inside the shelf area. */
export const NO_HANDS_MIN_SECONDS = 86_400;

export function placementSince(now: Date): Date {
  return new Date(now.getTime() - PLACEMENT_LOOKBACK_DAYS * 24 * 60 * 60_000);
}

export function sceneSince(now: Date): Date {
  return new Date(now.getTime() - SCENE_LOOKBACK_HOURS * 60 * 60_000);
}

/** The first issue that applies, in this order, or null. */
export function placementIssue(
  summary: PlacementSummary | null | undefined,
): PlacementIssue | null {
  if (!summary) return null;
  if (summary.sceneChecksMoved >= 1 && summary.sceneChecksMoved > summary.sceneChecksSteady) {
    return 'view_moved';
  }
  if (
    summary.monitoredSeconds >= HANDS_NOT_COUNTED_MIN_SECONDS &&
    summary.windowsRejected >= HANDS_NOT_COUNTED_MIN_REJECTED_WINDOWS &&
    summary.reachesSent === 0
  ) {
    return 'hands_not_counted';
  }
  if (summary.monitoredSeconds >= NO_HANDS_MIN_SECONDS && summary.windowsInsidePalm === 0) {
    return 'no_hands';
  }
  return null;
}

/**
 * The phone and staff read the same sentence with no button, so each says who
 * acts and where.
 */
export const PLACEMENT_COPY: Readonly<Record<PlacementIssue, string>> = {
  view_moved:
    'The camera’s view has moved since its shelf area was drawn, so reaches may not count. An owner or manager can redraw the shelf area on the camera computer: Camera settings → Manage → Edit watched area.',
  hands_not_counted:
    'Hands reach this shelf, but none have gone in far enough to count. An owner or manager can move the camera closer, or redraw the shelf area on the camera computer so it covers the whole shelf, ends included: Camera settings → Manage → Edit watched area.',
  no_hands:
    'This camera has watched for over a day without seeing a hand at the shelf. If people use this shelf, an owner or manager can move the camera closer so hands and labels are clear, then redraw the shelf area on the camera computer: Camera settings → Manage → Edit watched area.',
};
