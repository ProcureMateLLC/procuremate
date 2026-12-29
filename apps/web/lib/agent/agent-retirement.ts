/**
 * Housekeeping for linked camera runtimes, run by the helper-health cron.
 *
 * `agents.status` is written `online` by every heartbeat and `offline` only by a
 * Helper's own final report, so a computer that lost power or its network stayed
 * `online` for good (production on 2026-10-23: 9 rows `online`, 6 of them silent
 * for over a week). Every surface already judges liveness by heartbeat age; this
 * makes the row say the same. Linked-runtime credentials stay valid so a computer
 * returning from an outage can resume without pairing again.
 */

/** Silent this long, a runtime is not running, whatever its row last said. */
export const AGENT_OFFLINE_AFTER_MS = 15 * 60 * 1000;

export function silentCutoff(now: Date, afterMs: number): string {
  return new Date(now.getTime() - afterMs).toISOString();
}
