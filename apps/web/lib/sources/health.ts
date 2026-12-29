import type { SourceHealth } from './processing';

/** Capture scheduling is separate from connection status and source coverage.
 * Use the actual poll deadline and server sample, never a business-event date,
 * a guessed freshness interval or the browser's clock. */
export function sourceCaptureState(source: SourceHealth[number]) {
  if (source.provider === 'file') return 'manual';
  if (source.status !== 'active') return 'inactive';
  const poll = source.poll;
  if (!poll) return 'unknown';
  const sampledAt = Date.parse(poll.sampledAt);
  if (poll.leaseUntil && Date.parse(poll.leaseUntil) > sampledAt) return 'running';
  if (poll.retryStopped) return 'stopped';
  if (!poll.nextAttemptAt) return 'unknown';
  if (Date.parse(poll.nextAttemptAt) <= sampledAt)
    return source.lastSuccessAt ? 'overdue' : 'pending';
  return source.lastErrorCode ? 'retry_scheduled' : 'scheduled';
}
