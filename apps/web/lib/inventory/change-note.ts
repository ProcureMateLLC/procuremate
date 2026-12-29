/**
 * Humanize `inventory_changes.notes` for display (PM-285).
 *
 * The column is overloaded: most writers store a machine resolution-proof
 * object serialized as text (e.g. `{"kind":"user_stated","ref_id":null}` — see
 * `apply_inventory_change_v2`), while variance/discrepancy rows and synthesized
 * lifecycle events ("Approved", "Received") carry a plain human note. (Transfers
 * also write the JSON proof here; a regular transfer's human note lives on
 * `transfers.notes`, which this helper never reads — but a guest room-QR move
 * writes its plain "Moved by X (room QR)" note straight into this column, and that
 * one does pass through verbatim.) Every feed that shows a note must go through
 * this one helper so raw
 * payloads can never reach the UI — including proof kinds added in the future,
 * which fall back to being suppressed (the row still renders; it just carries
 * no note) rather than dumped.
 */

const PROOF_LABELS: Record<string, string> = {
  user_stated: 'entered manually',
  user_confirmed: 'confirmed',
  invoice: 'from invoice',
  vision_high: 'camera detected',
  vision_verified: 'camera verified',
};

/** The `room_qr` note a guest write stamps: who did what through a room QR. */
export interface RoomQrNote {
  action: 'consume' | 'add';
  submitter: string;
}

// The guest room-QR add/consume flows stamp `{kind:'room_qr', ...}` into
// inventory_changes.notes so the write can be attributed to the person who scanned,
// even without an account. The two writers differ in shape: the consume route stamps
// an explicit `action:'consume'`; the `room_qr_add_item` RPC omits `action` entirely,
// so a room_qr note with no action IS an add. (Guest moves write a plain human string
// "Moved by X (room QR)" — not JSON — so they never parse here; humanizeChangeNote
// passes that through verbatim.)
export function parseRoomQrNote(note: string | null | undefined): RoomQrNote | null {
  if (!note) return null;
  const trimmed = note.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.kind !== 'room_qr') return null;
    const submitter = parsed.submitter;
    if (typeof submitter !== 'string' || submitter.trim().length === 0) return null;
    // Absent action means add (that writer omits it); an explicit action must be one
    // we understand, or the note is a shape we don't and we drop it.
    const raw = parsed.action;
    if (raw !== undefined && raw !== 'consume' && raw !== 'add') return null;
    return { action: raw === 'consume' ? 'consume' : 'add', submitter: submitter.trim() };
  } catch {
    return null;
  }
}

const ROOM_QR_VERB: Record<RoomQrNote['action'], string> = {
  consume: 'Taken',
  add: 'Added',
};

/** A human-readable note, or null when there is nothing displayable. */
export function humanizeChangeNote(note: string | null | undefined): string | null {
  if (!note) return null;
  const trimmed = note.trim();
  if (trimmed.length === 0) return null;
  // Machine payloads are JSON objects/arrays. A room-QR guest write becomes a
  // "Taken by Maria (room QR)" attribution; a known proof kind gets its friendly
  // label; anything else JSON-shaped is suppressed outright — an unknown machine
  // payload must never render, and a real human note starting with "{" is not a
  // thing our writers produce.
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const roomQr = parseRoomQrNote(trimmed);
    if (roomQr) return `${ROOM_QR_VERB[roomQr.action]} by ${roomQr.submitter} (room QR)`;
    try {
      const parsed = JSON.parse(trimmed) as { kind?: unknown } | unknown[];
      const kind = !Array.isArray(parsed) && typeof parsed.kind === 'string' ? parsed.kind : null;
      return kind ? (PROOF_LABELS[kind] ?? null) : null;
    } catch {
      return null;
    }
  }
  return trimmed;
}
