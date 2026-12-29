import type { CameraHelperStatus } from './contracts';

const HOUR_MS = 60 * 60 * 1_000;
const GRACE_MS = 2 * HOUR_MS;
const IDLE_SECONDS = 30 * 60;
const MAX_WAIT_MS = 3 * 24 * HOUR_MS;
const STALE_BUSY_MS = 10 * 60 * 1_000;
const RETRY_BACKOFF_MS = 24 * HOUR_MS;

interface AutoInstallState {
  downloadedAtMs: number;
  nowMs: number;
  idleSeconds: number;
  localHour: number;
  lastAutoAttemptMs: number | null;
  sessionEnding: boolean;
  helperQuietSeconds: number | null;
}

type HelperActivity = Pick<
  CameraHelperStatus,
  'agentId' | 'phase' | 'restartCount' | 'diagnostics'
>;

/** Result latency is a duration, so measure quiet time from observed activity instead. */
export class HelperQuietPeriod {
  private previous: { agentId: string | null; restartCount: number; resultCount: number } | null =
    null;
  private quietSinceMs: number | null = null;
  private busy: { signature: string; unchangedSinceMs: number } | null = null;

  observe(status: HelperActivity | null, nowMs: number, downloadAgeMs = 0): number | null {
    if (this.quietSinceMs !== null && nowMs < this.quietSinceMs) this.quietSinceMs = nowMs;
    const diagnostics = status?.diagnostics;
    // A stopped or unavailable Helper must be able to receive the update that
    // repairs it. Preserve known recent work, but do not invent an active queue.
    if (!status || !diagnostics) {
      this.busy = null;
      return this.quietSinceMs === null ? Infinity : (nowMs - this.quietSinceMs) / 1_000;
    }
    const events = diagnostics.events;
    // A reach still recording is work in flight before it reaches the clip
    // queue. Only a running Helper records; a stopped one's count is stale.
    const recording = status.phase === 'running' ? (diagnostics.pipelineClips ?? 0) : 0;
    if (events && (events.queued > 0 || events.activeSeconds !== null || recording > 0)) {
      // A live worker advances its work ages. Changes to its generation, queue
      // or results also restart this window, even if the ages happen to match.
      const signature = JSON.stringify([
        status.agentId,
        status.restartCount,
        diagnostics.resultCount,
        events.queued,
        events.activeSeconds,
        events.oldestSeconds,
        events.completed,
        events.failed,
        events.dropped,
        events.replaced,
        recording,
      ]);
      if (this.busy?.signature !== signature || nowMs < this.busy.unchangedSinceMs)
        this.busy = { signature, unchangedSinceMs: nowMs };
      this.previous = null;
      this.quietSinceMs = nowMs;
      const unchangedMs = nowMs - this.busy.unchangedSinceMs;
      // A hung Helper must not block its repair forever. Keep all ordinary
      // idle/session/backoff guards, and never bypass advancing work.
      if (downloadAgeMs >= MAX_WAIT_MS && unchangedMs >= STALE_BUSY_MS) return unchangedMs / 1_000;
      return null;
    }
    this.busy = null;
    if (
      this.quietSinceMs === null ||
      nowMs < this.quietSinceMs ||
      this.previous?.agentId !== status.agentId ||
      this.previous.restartCount !== status.restartCount ||
      this.previous.resultCount !== diagnostics.resultCount
    )
      this.quietSinceMs = nowMs;
    this.previous = {
      agentId: status.agentId,
      restartCount: status.restartCount,
      resultCount: diagnostics.resultCount,
    };
    return (nowMs - this.quietSinceMs) / 1_000;
  }
}

/** One reason per skipped timer tick, shared by eligibility and its log entry. */
export function autoInstallDeferralReason(state: AutoInstallState): string | null {
  const age = state.nowMs - state.downloadedAtMs;
  if (state.sessionEnding) return 'Windows session is ending';
  if (state.helperQuietSeconds === null) return 'Helper has queued or active work';
  if (!(state.helperQuietSeconds >= 120)) return 'Helper has not been quiet for 120 seconds';
  if (!(age >= GRACE_MS)) return 'Download is less than two hours old';
  if (!(state.idleSeconds >= IDLE_SECONDS)) return 'Computer has not been idle for 30 minutes';
  if (
    state.lastAutoAttemptMs !== null &&
    !(state.nowMs - state.lastAutoAttemptMs >= RETRY_BACKOFF_MS)
  )
    return 'Waiting 24 hours after a failed automatic install';
  if (!(state.localHour >= 1 && state.localHour < 5) && age < MAX_WAIT_MS)
    return 'Waiting for 1–5 AM local time';
  return null;
}

export function shouldAutoInstall(state: AutoInstallState): boolean {
  return autoInstallDeferralReason(state) === null;
}
