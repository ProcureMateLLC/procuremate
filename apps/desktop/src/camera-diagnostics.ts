import type { CameraRuntimeDiagnostics, RuntimeQueueHealth } from './contracts';

export const RECENT_FAILURE_WINDOW_MS = 10 * 60_000;

export interface FailureMemory {
  framesFailed: number;
  eventsFailed: number;
  lastIncreaseAt: number | null;
}

/** Keep this per child; unavailable polls do not reset the observed counters. */
export function nextFailureMemory(
  value: Pick<CameraRuntimeDiagnostics, 'frames' | 'events'> | null | undefined,
  priorMemory?: FailureMemory,
  now = Date.now(),
): FailureMemory | undefined {
  if (!value?.frames || !value.events) return priorMemory;
  const framesFailed = value.frames.failed;
  const eventsFailed = value.events.failed;
  const increased =
    framesFailed > (priorMemory?.framesFailed ?? 0) ||
    eventsFailed > (priorMemory?.eventsFailed ?? 0);
  return {
    framesFailed,
    eventsFailed,
    lastIncreaseAt: increased ? now : (priorMemory?.lastIncreaseAt ?? null),
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function seconds(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function queue(value: unknown): RuntimeQueueHealth | null {
  const row = record(value);
  if (
    !row ||
    !count(row.queued) ||
    !count(row.retained_bytes) ||
    !count(row.dropped) ||
    !count(row.replaced) ||
    row.replaced > row.dropped ||
    !count(row.completed) ||
    !count(row.failed) ||
    !seconds(row.oldest_seconds) ||
    !seconds(row.active_seconds) ||
    !seconds(row.last_drop_seconds_ago)
  )
    return null;
  return {
    queued: row.queued,
    retainedBytes: row.retained_bytes,
    dropped: row.dropped,
    replaced: row.replaced,
    completed: row.completed,
    failed: row.failed,
    oldestSeconds: row.oldest_seconds,
    activeSeconds: row.active_seconds,
    lastDropSecondsAgo: row.last_drop_seconds_ago,
  };
}

const unavailable: CameraRuntimeDiagnostics = {
  cameras: [],
  frames: null,
  events: null,
  resultCount: 0,
  lastResultSeconds: null,
  p95ResultSeconds: null,
  maxResultSeconds: null,
  warning: 'unavailable',
};

/** Closed projection: credentials, addresses, images and arbitrary helper fields stay out of IPC. */
export function summarizeDiagnostics(
  value: unknown,
  failureMemory?: FailureMemory,
  now = Date.now(),
): CameraRuntimeDiagnostics | null {
  // Existing installed helpers predate this optional local contract.
  if (value === undefined || value === null) return null;
  const root = record(value);
  if (!root || !Array.isArray(root.cameras)) return unavailable;
  const frames = queue(root.frames);
  const events = queue(root.events);
  const latency = record(root.result_latency);
  if (
    !frames ||
    !events ||
    !latency ||
    !count(latency.results) ||
    !seconds(latency.last_seconds) ||
    !seconds(latency.p95_seconds) ||
    !seconds(latency.max_seconds)
  )
    return unavailable;
  const cameras: CameraRuntimeDiagnostics['cameras'] = [];
  for (const raw of root.cameras) {
    const row = record(raw);
    if (
      !row ||
      typeof row.camera_id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.camera_id) ||
      !['live', 'starting', 'stalled'].includes(String(row.state)) ||
      !seconds(row.frame_age_seconds) ||
      !count(row.decoded_frames) ||
      !count(row.capture_failures)
    ) {
      return unavailable;
    }
    cameras.push({
      cameraId: row.camera_id,
      state: row.state as 'live' | 'starting' | 'stalled',
      frameAgeSeconds: row.frame_age_seconds,
      decodedFrames: row.decoded_frames,
      captureFailures: row.capture_failures,
      // Only this allowlisted reason crosses IPC; other helper text stays out.
      loginNeeded: row.reason === 'login_rejected',
    });
  }
  // These are operational warning windows, not recognition acceptance thresholds.
  // Coalescing waiting frames is normal; only rejected work stamps lastDropSecondsAgo.
  const recentDrop = [frames, events].some(
    (stage) => stage.lastDropSecondsAgo !== null && stage.lastDropSecondsAgo <= 60,
  );
  const lastIncreaseAt = nextFailureMemory({ frames, events }, failureMemory, now)?.lastIncreaseAt;
  const recentFailure = lastIncreaseAt != null && now - lastIncreaseAt < RECENT_FAILURE_WINDOW_MS;
  const warning = cameras.some((camera) => camera.loginNeeded)
    ? 'login'
    : cameras.some((camera) => camera.state === 'stalled')
      ? 'stalled'
      : recentDrop || (frames.oldestSeconds ?? 0) > 2
        ? 'overloaded'
        : (events.oldestSeconds ?? 0) > 120
          ? 'delayed'
          : recentFailure
            ? 'failed'
            : null;
  return {
    cameras,
    frames,
    events,
    warning,
    resultCount: latency.results,
    lastResultSeconds: latency.last_seconds,
    p95ResultSeconds: latency.p95_seconds,
    maxResultSeconds: latency.max_seconds,
    // Optional: older Helpers do not send it, and a bad value is not a fault.
    pipelineClips: count(root.pipeline_clips) ? root.pipeline_clips : null,
  };
}
