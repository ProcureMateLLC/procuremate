/**
 * When has monitoring actually stopped?
 *
 * This is the one rule behind every "camera offline" signal — the fast
 * `/api/cron/helper-health` sweep and the daily digest both read it, so the two can
 * never tell an org different stories about the same shelves.
 *
 * Pure and Supabase-free: `*-load` shapes rows into `OfflineAlertInput`.
 */

import { isBrowserCameraConnectionType } from '@/lib/cameras/connection-type';

/**
 * How long a helper may stay silent before it counts as down for ALERTING.
 *
 * Deliberately longer than the 3-minute window the /camera screen uses. A screen can
 * flip to "offline" the moment a heartbeat is late and flip back a second later at no
 * cost; an email cannot be un-sent, and a helper that is merely restarting or on a
 * flaky connection must not page anyone. Heartbeats arrive every 30s, so 15 minutes is
 * ~30 consecutive misses — no longer a blip.
 */
export const HELPER_SILENT_AFTER_MS = 15 * 60_000;

/**
 * How long a camera may go unreported before it counts as offline. Matches the one
 * hour the notification preference already promises the user
 * ("Email when a camera stops reporting for more than an hour").
 */
export const CAMERA_STALE_AFTER_MS = 60 * 60_000;

/** Only active camera rows can be expected to report frames. */
const MONITORING_STATUSES = new Set(['active']);

/**
 * Agent rows in these states were actually claimed by an org. `unpaired` and `expired`
 * rows are pairing attempts, not monitoring — an abandoned setup must never read as an
 * outage, or the org is told every 15 minutes that something it never finished has
 * stopped.
 */
const PAIRED_AGENT_STATUSES = new Set(['online', 'offline']);

export interface OfflineAlertInput {
  now: Date;
  agents: { id: string; status: string; lastHeartbeatAt: string | null }[];
  cameras: {
    id: string;
    label: string | null;
    status: string;
    connectionType: string;
    clipConsentCurrent?: boolean;
    agentRef: string | null;
    lastSeenAt: string | null;
    /** `frame_egress_acknowledged_at`: when the camera's clip OK was recorded. */
    clipConsentAt?: string | null;
    /** `device_info.monitoring_resumed_at`, stamped by the resume RPC. */
    monitoringResumedAt?: string | null;
  }[];
}

/** The timestamps that say when a camera last had reason to be heard from. */
export interface CameraReportingTimes {
  connectionType: string;
  lastSeenAt: string | null;
  clipConsentAt?: string | null;
  monitoringResumedAt?: string | null;
}

export interface OfflineAlertModel {
  /** Helpers whose heartbeat has stopped for longer than the tolerance window. */
  helpersOffline: number;
  /** Cameras that should be reporting and are not. */
  camerasOffline: { id: string; label: string; lastSeenAt: string | null }[];
  /**
   * True when at least one thing that was supposed to be watching stock is not.
   * An org with nothing set up is not "stopped" — it never started.
   */
  monitoringStopped: boolean;
}

/** Paused, retired and consent-gated cameras cannot report frames. */
export function expectedToReport(camera: {
  status: string;
  connectionType: string;
  clipConsentCurrent?: boolean;
}): boolean {
  return (
    MONITORING_STATUSES.has(camera.status) &&
    !isBrowserCameraConnectionType(camera.connectionType) &&
    !(camera.connectionType === 'rtsp' && camera.clipConsentCurrent === false)
  );
}

/**
 * Since when a camera should have been reporting: its newest frame, or a fresh start
 * after it. A network camera whose clip OK was just recorded, or whose monitoring was
 * just resumed, keeps an old `last_seen_at` from before it was held; measuring from
 * that would email "camera offline" before the Helper could pick it up. The start
 * gives it the whole window instead. Null when nothing valid is known.
 */
export function cameraReportingSince(camera: CameraReportingTimes): string | null {
  const candidates =
    camera.connectionType === 'rtsp'
      ? [camera.lastSeenAt, camera.clipConsentAt, camera.monitoringResumedAt]
      : [camera.lastSeenAt];
  let newest: { value: string; at: number } | null = null;
  for (const value of candidates) {
    if (!value) continue;
    const at = new Date(value).getTime();
    if (Number.isFinite(at) && (newest === null || at > newest.at)) newest = { value, at };
  }
  return newest?.value ?? null;
}

/** The one camera staleness rule: the fast sweep and the daily digest both ask it. */
export function isCameraStale(camera: CameraReportingTimes, now: Date): boolean {
  return !isFresh(cameraReportingSince(camera), now, CAMERA_STALE_AFTER_MS);
}

export function assessOfflineRisk(input: OfflineAlertInput): OfflineAlertModel {
  const monitoringCameras = input.cameras.filter(expectedToReport);
  const monitoringOwners = new Set(monitoringCameras.map((camera) => camera.agentRef));

  const helpersOffline = input.agents.filter(
    (agent) =>
      PAIRED_AGENT_STATUSES.has(agent.status) &&
      // A silent Helper that owns nothing being watched has not stopped monitoring.
      // Camera staleness below still detects missing feeds independently of ownership.
      monitoringOwners.has(agent.id) &&
      // Never having beaten at all is not an outage — it is a setup that was
      // abandoned. Alerting on it would tell an org every 15 minutes that
      // something it never finished has stopped.
      agent.lastHeartbeatAt !== null &&
      !isFresh(agent.lastHeartbeatAt, input.now, HELPER_SILENT_AFTER_MS),
  ).length;

  const camerasOffline = monitoringCameras
    .filter((camera) => isCameraStale(camera, input.now))
    .map((camera) => ({
      id: camera.id,
      // The discovery sweep writes the literal 'Camera' when ONVIF reports no
      // brand/model, and the column is nullable besides.
      label: camera.label?.trim() ? camera.label.trim() : 'Camera',
      lastSeenAt: camera.lastSeenAt,
    }));

  return {
    helpersOffline,
    camerasOffline,
    monitoringStopped: helpersOffline > 0 || camerasOffline.length > 0,
  };
}

/**
 * A missing timestamp is NOT fresh. A never-connected camera is precisely the case
 * most likely to be misconfigured, so it must alert rather than slip through the way
 * a SQL `<` comparison drops NULLs.
 */
function isFresh(value: string | null, now: Date, windowMs: number): boolean {
  if (!value) return false;
  const at = new Date(value).getTime();
  if (!Number.isFinite(at)) return false;
  return now.getTime() - at <= windowMs;
}
