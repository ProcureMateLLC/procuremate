/**
 * Waiting time in the coarsest unit that is still true.
 *
 * "2h" beats "2 hours and 14 minutes" on a row someone is scanning, and nobody
 * acts on the minutes. Shared by the hub's inbox and the shelf, so the same wait
 * never reads two different ways in two places.
 *
 * Pure + Supabase-free.
 */
export function relativeAge(iso: string, now: Date = new Date()): string {
  const ms = now.getTime() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The same age as a sentence fragment: "10d ago", or "just now".
 *
 * `relativeAge` returns a bare duration, so every caller that wants prose has to
 * remember that "just now" is the one value "… ago" cannot be suffixed onto —
 * and each one that forgets prints "just now ago". Three camera surfaces had
 * each grown their own spelling of this; keeping it here means the same age
 * never reads two ways, which is the whole point of `relativeAge` above.
 */
export function relativeAgeAgo(iso: string, now: Date = new Date()): string {
  const age = relativeAge(iso, now);
  return age === 'just now' ? age : `${age} ago`;
}
