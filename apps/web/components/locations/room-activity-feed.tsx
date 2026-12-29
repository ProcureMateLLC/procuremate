import { timeAgo } from '@/lib/utils/format';
import { changeSourceText } from '@/lib/inventory/timeline';
import { parseRoomQrNote, type RoomQrNote } from '@/lib/inventory/change-note';
import type { RoomActivityEntry } from '@/lib/locations/activity-load';

// Inline, mid-sentence verbs ("Maria took…") — a different tense than change-note's
// sentence-leading "Taken by…", but keyed off the same action union so the two can't
// drift onto a case the parser stopped producing.
const ROOM_QR_VERB: Record<RoomQrNote['action'], string> = { consume: 'took', add: 'added' };

/**
 * A room's recent activity — the accountability surface (who touched what, when).
 * Reads the same `inventory_changes` ledger as the item timeline; here it's
 * flattened to a compact per-room feed for the room detail rail.
 */
export function RoomActivityFeed({
  entries,
  unavailable,
}: {
  entries: RoomActivityEntry[];
  unavailable?: boolean;
}) {
  if (unavailable) {
    return <p className="loc-noact loc-noact-err">Activity unavailable right now.</p>;
  }
  if (entries.length === 0) {
    return <p className="loc-noact">No activity yet.</p>;
  }
  return (
    <div className="room-feed">
      {entries.map((e) => {
        // A guest/staff room-QR add or consume is attributed to the person who
        // scanned — taken from the JSON note (they may have no account) — and tagged
        // "room QR" rather than the raw "manual" source it rides on. (QR moves carry a
        // plain-text note, not JSON, so they fall through to the normal actor/source.)
        const roomQr = parseRoomQrNote(e.note);
        // A camera change no person approved is the camera's own (PM-497). The
        // label after it names the camera, which is named after this room, so the
        // subject is just "Camera".
        const automatic = e.automatic ?? null;
        const who = roomQr?.submitter ?? (automatic ? 'Camera' : null) ?? e.actorName ?? 'Someone';
        const initial = who.charAt(0).toUpperCase();
        const verb = roomQr
          ? ROOM_QR_VERB[roomQr.action]
          : e.delta > 0
            ? 'added'
            : e.delta < 0
              ? 'adjusted'
              : 'updated';
        const item = e.itemName ?? 'an item';
        const src = roomQr ? 'room QR' : e.source ? changeSourceText(e.source, automatic) : null;
        return (
          <div key={e.id} className="room-feed-item">
            <span className="loc-av" aria-hidden>
              {initial}
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="room-feed-txt">
                <b>{who}</b> {verb} {item}
                {src ? ` · ${src}` : ''}
              </div>
              <div className="room-feed-when">{timeAgo(e.at)}</div>
            </div>
            {e.delta !== 0 && (
              <span className={`room-feed-delta ${e.delta > 0 ? 'pos' : 'neg'}`}>
                {e.delta > 0 ? `+${e.delta}` : e.delta}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
