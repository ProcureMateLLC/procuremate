/**
 * Inventory Timeline view model (PM-266 Phase 1). A per-item, newest-first event
 * stream that doubles as the accountability surface: who moved what, where, and
 * whether it was flagged.
 *
 * Pure + Supabase-free so the tone/label/day-grouping logic is unit-tested
 * directly; the client component fetches `GET /api/inventory/[id]/timeline` and
 * renders what these helpers return. The wire shape (`TimelineEvent`) is the
 * frozen contract the team's route returns.
 */

import { humanizeChangeNote } from './change-note';

export type TimelineEventType =
  | 'received'
  | 'consumed'
  | 'adjusted'
  | 'transfer_in'
  | 'transfer_out'
  | 'waste'
  | 'sample'
  | 'lifecycle'
  | 'variance';

export interface TimelineEvent {
  id: string;
  at: string; // ISO timestamp
  type: TimelineEventType;
  delta: number; // signed; 0 for lifecycle/variance
  before: number;
  after: number;
  source: string | null;
  actorName: string | null;
  roomName: string | null;
  note: string | null;
  flagged: boolean;
  /** True only for a count change the undo RPC would accept (see build-timeline). */
  undoable: boolean;
  /** Set only on a camera change no person approved (autonomous mode, PM-497). */
  automatic?: AutomaticChange;
}

/** A camera change no person approved, and the camera that made it (null when unread). */
export interface AutomaticChange {
  camera: string | null;
}

// Tone drives the node/delta/balance color. Only the four hx-* supported tones —
// flagged/variance emphasis rides on the source pill (is-warn/is-err) instead, so
// no new CSS is needed.
export type EventTone = 'in' | 'out' | 'move' | 'neutral';

// Friendly source labels, matching the History page's SOURCE_LABELS so a row
// reads the same wherever it appears.
const SOURCE_LABELS: Record<string, string> = {
  manual: 'Manual adjustment',
  camera: 'Camera',
  purchased: 'Purchase',
  grant_funded: 'Grant',
  vendor_delivery: 'Delivery',
  internal_transfer: 'Transfer',
  transfer: 'Transfer',
  customer_return: 'Return',
  return: 'Return',
  sample: 'Sample',
  kitchen_use: 'Kitchen use',
  waste: 'Waste',
  correction: 'Correction',
  unknown: 'Unknown',
};

export function sourceLabel(source: string | null): string {
  if (!source) return 'Unknown';
  return SOURCE_LABELS[source] ?? source.replace(/_/g, ' ');
}

export function automaticChangeLabel(camera: string | null): string {
  return `Updated automatically by ${camera ?? 'a camera'}`;
}

/**
 * The one source label every change list shows: Activity, the item timeline, the
 * room feed, the phone's item detail and Argus. An automatic camera change names
 * the camera that made it.
 */
export function changeSourceText(
  source: string | null,
  automatic?: AutomaticChange | null,
): string {
  return automatic ? automaticChangeLabel(automatic.camera) : sourceLabel(source);
}

// Headline verb for each event type. The delta and balance carry the numbers; the
// label just names the action.
const TYPE_LABELS: Record<TimelineEventType, string> = {
  received: 'Received',
  consumed: 'Consumed',
  adjusted: 'Adjusted',
  transfer_in: 'Moved in',
  transfer_out: 'Moved out',
  waste: 'Waste',
  sample: 'Sample',
  lifecycle: 'Status',
  variance: 'Variance',
};

export function typeLabel(type: TimelineEventType): string {
  return TYPE_LABELS[type];
}

// Lifecycle rows are quiet status notes ("Approved by Casey", "Marked
// purchased") — no delta, no balance bar, just the note.
export function isQuiet(event: TimelineEvent): boolean {
  return event.type === 'lifecycle';
}

export function eventTone(event: TimelineEvent): EventTone {
  switch (event.type) {
    case 'received':
      return 'in';
    case 'transfer_in':
    case 'transfer_out':
      return 'move';
    case 'consumed':
    case 'waste':
    case 'sample':
      return 'out';
    case 'adjusted':
      return event.delta >= 0 ? 'in' : 'out';
    case 'lifecycle':
    case 'variance':
      return 'neutral';
  }
}

// The source pill's tone. Accountability emphasis (flagged → is-err, variance →
// is-warn) wins; otherwise the pill stays calm/neutral so urgency is reserved for
// rows that actually need a look.
export function pillToneClass(event: TimelineEvent): string {
  if (event.flagged) return 'pm-pill is-err';
  if (event.type === 'variance') return 'pm-pill is-warn';
  return 'pm-pill';
}

// The "+50 Received" headline. Lifecycle rows use the note (or a fallback) since
// they carry no delta.
export function headline(event: TimelineEvent): string {
  if (isQuiet(event)) {
    // Lifecycle notes are server-authored plain text, but sanitize anyway so a
    // future writer can't put JSON in a headline.
    const note = humanizeChangeNote(event.note);
    return note ?? typeLabel(event.type);
  }
  return typeLabel(event.type);
}

/**
 * Whether `camera` is this room's camera name: the room's name, or it numbered
 * ("Pantry 2"). "Pantry Annex" is another room's camera, not Pantry's.
 */
function cameraNamedForRoom(camera: string | null | undefined, roomName: string): boolean {
  if (!camera) return false;
  if (camera === roomName) return true;
  const escaped = roomName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped} \\d+$`).test(camera);
}

// "by Maria · Break room" — the accountability subtitle. A flagged/variance note
// is appended so the reason rides along with the row. Notes pass through
// humanizeChangeNote (PM-285): resolution-proof JSON becomes its friendly label
// ("entered manually"), unknown machine payloads are suppressed, plain human
// notes come through verbatim.
export function subtitleParts(event: TimelineEvent): string[] {
  const parts: string[] = [];
  if (event.actorName) parts.push(`by ${event.actorName}`);
  // A camera is named after its room ("Pantry", or "Pantry 2" when the room has
  // more than one), so an automatic change whose label already names this room's
  // camera does not repeat the room. A camera moved or renamed since keeps it.
  if (event.roomName && !cameraNamedForRoom(event.automatic?.camera, event.roomName)) {
    parts.push(event.roomName);
  }
  if (!isQuiet(event)) {
    const note = humanizeChangeNote(event.note);
    if (note) parts.push(note);
  }
  return parts;
}

// Stable local-day key (YYYY-M-D) so bucketing matches the user's timezone,
// mirroring the History timeline.
export function dayKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export interface TimelineDayGroup {
  key: string;
  at: string; // representative timestamp (the group's first/newest event)
  events: TimelineEvent[];
}

// Group an already newest-first list into contiguous day buckets, preserving
// order within and across groups. Label formatting (Today/Yesterday) lives in the
// component since it depends on the current date.
export function groupEventsByDay(events: TimelineEvent[]): TimelineDayGroup[] {
  const out: TimelineDayGroup[] = [];
  for (const e of events) {
    const k = dayKey(e.at);
    const g = out[out.length - 1];
    if (g?.key === k) g.events.push(e);
    else out.push({ key: k, at: e.at, events: [e] });
  }
  return out;
}
