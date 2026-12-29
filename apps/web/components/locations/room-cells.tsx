import Link from 'next/link';
import { timeAgo } from '@/lib/utils/format';
import { deriveUserName } from '@/components/design/format';
import type { LastActivity } from '@/lib/locations/activity-load';

/**
 * Thresholds set, out of everything the room holds — "0/9" with a thin fill bar,
 * muted when nothing is set.
 */
export function ParCoverage({ set, total }: { set: number; total: number }) {
  const pct = total > 0 ? Math.round((set / total) * 100) : 0;
  const none = set === 0;
  const partial = set > 0 && set < total;
  return (
    <span
      className={`loc-par ${partial ? 'is-partial' : ''}`}
      title={`${set} of ${total} ${total === 1 ? 'item has' : 'items have'} a target level set`}
    >
      <span className="loc-par-bar" aria-hidden>
        <i style={{ width: `${pct}%` }} />
      </span>
      <span className={none ? 'loc-par-none' : undefined}>
        {set}/{total}
      </span>
    </span>
  );
}

export function CameraTag({
  live,
  lastSeenAt,
  retired = false,
  canManage = false,
  setupHref,
  roomName,
}: {
  live: boolean;
  lastSeenAt: string | null;
  /** A retired browser camera is assigned to this room (`LocationRow.cameraRetired`). */
  retired?: boolean;
  /** Owners and managers get the retired tag as a link to Cameras, where removal is. */
  canManage?: boolean;
  setupHref?: string | null;
  roomName?: string;
}) {
  const detail = lastSeenAt ? timeAgo(lastSeenAt) : null;
  // A retired browser camera is still assigned here (the Cameras page lists it
  // as Retired), so the room must not claim "No camera".
  const showRetired = !live && !detail && retired;
  const contents = (
    <>
      <svg
        viewBox="0 0 24 24"
        width="13"
        height="13"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden
      >
        <path d="M23 7l-7 5 7 5V7z" />
        <rect x="1" y="5" width="15" height="14" rx="2" />
      </svg>
      {live
        ? `Live${detail ? ` · ${detail}` : ''}`
        : detail
          ? `Offline · ${detail}`
          : showRetired
            ? 'Camera retired'
            : 'No camera'}
    </>
  );

  if (showRetired) {
    return canManage ? (
      <Link
        href="/camera"
        className="loc-cam is-off is-setup"
        aria-label={`Camera retired${roomName ? ` in ${roomName}` : ''} — remove it on the Cameras page`}
      >
        {contents}
      </Link>
    ) : (
      <span className="loc-cam is-off">{contents}</span>
    );
  }

  // Quiet, not a button. Most rooms have no camera, so a bordered "No camera"
  // control on every row was a column of identical buttons nagging about
  // something the operator hasn't done — it read as the loudest thing in the
  // list. The offer to set one up survives as a subtle link on hover/focus.
  if (!live && !detail && setupHref) {
    return (
      <Link
        href={setupHref}
        className="loc-cam is-off is-setup"
        aria-label={`Set up camera${roomName ? ` for ${roomName}` : ''}`}
      >
        {contents}
      </Link>
    );
  }

  // Nothing at all when there is no camera and nothing to set up: an identical
  // "No camera" on every row is the noisiest way to say "not configured", and
  // the column it sits under already names what the cell is for.
  if (!live && !detail) return null;

  return <span className={`loc-cam ${live ? 'is-on' : 'is-off'}`}>{contents}</span>;
}

export function LastActivityCell({
  activity,
  unavailable,
}: {
  activity: LastActivity | null;
  unavailable?: boolean;
}) {
  if (unavailable) return <span className="loc-noact loc-noact-err">Activity unavailable</span>;
  if (!activity) return <span className="loc-noact">No activity yet</span>;
  // The read falls back to the email when a user has no name set, which put a
  // full address on every row. Same derivation the account card uses.
  const raw = activity.actorName ?? 'Someone';
  const who = raw.includes('@') ? deriveUserName(raw) : raw;
  const initial = who.charAt(0).toUpperCase();
  return (
    <span className="loc-actor">
      <span className="loc-av" aria-hidden>
        {initial}
      </span>
      <span>
        <span className="loc-actor-name">{who}</span>{' '}
        <span className="loc-actor-when">· {timeAgo(activity.at)}</span>
      </span>
    </span>
  );
}

export type { RoomRowData } from '@/lib/locations/room-overview';
