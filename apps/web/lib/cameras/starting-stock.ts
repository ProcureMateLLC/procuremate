/**
 * Starting stock: the one-time shelf count that gives a camera room its starting
 * numbers. Pure planning for the page and its route, over the JSON that
 * `camera_stock_count_preflight`, `start_camera_stock_count` and
 * `commit_camera_stock_review` return (migration 20261020040200). No Supabase
 * here: `starting-stock-load.ts` reads, this decides what the page shows.
 */
import { formatDistance } from 'date-fns';
import { z } from 'zod';
import { STUCK_RESULT_MIN_AGE_MS } from '@/lib/agent/stuck-results';
import { effectiveUnit, isOneToOneUnit } from '@/lib/inventory/camera-unit-key';
import { pluralizeUnit } from '@/lib/inventory/units';

/** A camera computer heard from within this window is online. Matches the save's
 * pause barrier and HELPER_ONLINE_WINDOW_MS in camera-hub.ts. */
export const STARTING_STOCK_HELPER_ONLINE_MS = 3 * 60_000;
/** The save accepts "Save anyway" only this long after the pause. */
export const STARTING_STOCK_SAVE_ANYWAY_AFTER_MS = 3 * 60_000;
/** The countdown turns to a warning below this. */
export const STARTING_STOCK_WARN_MS = 5 * 60_000;
/** How often the page asks whether the camera computer stopped watching. */
export const STARTING_STOCK_POLL_MS = 15_000;
/** The most products one count can save (the commit's own limit). */
export const STARTING_STOCK_MAX_LINES = 500;
/** The largest count the database stores. */
export const STARTING_STOCK_MAX_COUNT = 2_147_483_647;
const WAITING_ROWS_SHOWN = 5;

// Database ids and timestamps. `z.guid()` accepts any well-formed id the
// database holds; Postgres timestamps carry microseconds and an offset.
const id = z.guid();
const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)), {
  message: 'Expected a timestamp',
});

export const startingStockPreflightSchema = z.object({
  camera_id: id,
  camera_status: z.string(),
  helper_linked: z.boolean(),
  room: z.object({ id, name: z.string(), countable: z.boolean() }).nullable(),
  area_drawn: z.boolean(),
  item_count: z.number().int().min(0),
  item_limit: z.number().int().positive(),
  room_cameras: z.array(
    z.object({
      camera_id: id,
      status: z.string(),
      paused_at: timestamp.nullable(),
      pause_confirmed_at: timestamp.nullable(),
      helper_last_heartbeat_at: timestamp.nullable(),
    }),
  ),
  waiting_total: z.number().int().min(0),
  waiting: z.array(
    z.object({
      kind: z.enum(['inference_result', 'camera_event']),
      id,
      status: z.string(),
      created_at: timestamp,
      camera_id: id.nullable(),
    }),
  ),
  last_confirmed_at: timestamp.nullable(),
  auto_apply_policy_bound: z.boolean(),
  server_now: timestamp,
});
export type StartingStockPreflight = z.infer<typeof startingStockPreflightSchema>;

const ticketItemSchema = z.object({
  inventory_item_id: id,
  display_name: z.string(),
  unit: z.string().nullable(),
  canonical_unit: z.string().nullable(),
  quantity_on_hand: z.number(),
});
export type StartingStockTicketItem = z.infer<typeof ticketItemSchema>;

export const startingStockTicketSchema = z.object({
  ticket_id: id,
  room_id: id,
  room_name: z.string(),
  expires_at: timestamp,
  server_now: timestamp,
  paused_camera_ids: z.array(id),
  closed_readings: z.number().int().min(0),
  items: z.array(ticketItemSchema),
});
export type StartingStockTicket = z.infer<typeof startingStockTicketSchema>;

/** The saved count's receipt, fresh or replayed (the scan receipt's other keys pass by). */
export const startingStockReceiptSchema = z.object({
  ticket_id: id,
  replayed: z.boolean(),
  kept_count: z.number().int().min(0),
  closed_readings: z.number().int().min(0),
  paused_camera_ids: z.array(id),
  pause_unconfirmed: z.boolean(),
});

/** What the route answers after a save: the receipt, and any camera that did not start again. */
export const startingStockSavedSchema = z.object({
  receipt: startingStockReceiptSchema,
  resumeFailures: z.array(z.object({ cameraId: id, message: z.string() })),
});
export type StartingStockSaved = z.infer<typeof startingStockSavedSchema>;

export type StartingStockBlockerCode =
  'no_room' | 'not_linked' | 'not_monitoring' | 'no_area' | 'no_items' | 'too_many_items';

export interface StartingStockBlocker {
  code: StartingStockBlockerCode;
  message: string;
  action?: { label: string; href: string };
}

export type StartingStockWaitingKind = 'in_review_list' | 'older' | 'processing';

/**
 * Whether the camera computer has confirmed it stopped watching:
 * - confirmed: no paused camera in the room is waiting for confirmation;
 * - waiting: an online camera computer has not confirmed yet;
 * - stuck: it still has not, three minutes after the pause, so the save accepts
 *   a confirmed "Save anyway";
 * - offline: every unconfirmed camera's computer has been silent for three
 *   minutes, so it does not block the save.
 */
export type StartingStockPauseStatus = 'confirmed' | 'waiting' | 'stuck' | 'offline';

/**
 * Why the count could not start a camera whose clip OK is missing or out of date.
 * The saved view's Start the camera button asks for that notice, so this points at
 * it rather than sending the person to the Cameras page.
 */
export const STARTING_STOCK_NOTICE_NEEDED =
  'It needs its camera notice confirmed first. Press Start the camera below to see the notice.';

export interface StartingStockPlan {
  state: 'blocked' | 'needs_discard' | 'ready';
  roomName: string | null;
  blockers: StartingStockBlocker[];
  waiting: {
    total: number;
    inReviewList: number;
    older: number;
    processing: number;
    rows: { id: string; when: string; kind: StartingStockWaitingKind }[];
    /** This camera's review list when every reading there is its own, else the whole list. */
    reviewHref: string;
  };
  /** The room's network cameras; `pausedIds` are the ones paused now. */
  cameras: { count: number; activeCount: number; pausedIds: string[] };
  lastCountedLabel: string;
  policyWarning: boolean;
  pause: StartingStockPauseStatus;
}

const SETUP_ACTION = { label: 'Open camera setup', href: '/camera/connect' };

/** Copy the page and the start refusal share, so both say the same thing. */
const BLOCKER_COPY = {
  no_room: "This camera isn't in a room yet.",
  not_linked: "This camera isn't linked to a camera computer.",
  not_monitoring: 'Finish setting up this camera before counting.',
  no_area: 'Draw the area the camera watches first.',
  noItems: (room: string) => `Add the products kept in ${room} first.`,
  tooManyItems: (room: string, limit: number) =>
    `${room} has more than ${limit} products. Counting here works for rooms with up to ${limit}.`,
};

function sinceLabel(iso: string, nowIso: string): string {
  return formatDistance(new Date(iso), new Date(nowIso), { addSuffix: true });
}

function blockersFor(preflight: StartingStockPreflight): StartingStockBlocker[] {
  const blockers: StartingStockBlocker[] = [];
  const room = preflight.room?.countable ? preflight.room : null;
  if (!room) {
    blockers.push({
      code: 'no_room',
      message: BLOCKER_COPY.no_room,
      action: { label: 'Choose its room', href: '/settings/cameras' },
    });
  }
  if (!preflight.helper_linked) {
    blockers.push({ code: 'not_linked', message: BLOCKER_COPY.not_linked, action: SETUP_ACTION });
  }
  if (preflight.camera_status !== 'active' && preflight.camera_status !== 'paused') {
    blockers.push({
      code: 'not_monitoring',
      message: BLOCKER_COPY.not_monitoring,
      action: SETUP_ACTION,
    });
  }
  // The area and the products belong to the room: without one there is
  // nothing more to say about them.
  if (!room) return blockers;
  if (!preflight.area_drawn) {
    blockers.push({
      code: 'no_area',
      message: BLOCKER_COPY.no_area,
      action: {
        label: 'Edit watched area',
        href: `/camera/connect?edit_camera=${encodeURIComponent(preflight.camera_id)}`,
      },
    });
  }
  if (preflight.item_count === 0) {
    blockers.push({
      code: 'no_items',
      message: BLOCKER_COPY.noItems(room.name),
      action: { label: 'Add products', href: '/inventory' },
    });
  } else if (preflight.item_count > preflight.item_limit) {
    blockers.push({
      code: 'too_many_items',
      message: BLOCKER_COPY.tooManyItems(room.name, preflight.item_limit),
      action: { label: 'Move products to another room', href: '/locations' },
    });
  }
  return blockers;
}

function waitingKind(
  row: StartingStockPreflight['waiting'][number],
  visibleIds: ReadonlySet<string>,
  now: Date,
): StartingStockWaitingKind {
  if (
    row.kind === 'inference_result' &&
    row.status === 'pending' &&
    now.getTime() - Date.parse(row.created_at) < STUCK_RESULT_MIN_AGE_MS
  ) {
    return 'processing';
  }
  return visibleIds.has(row.id) ? 'in_review_list' : 'older';
}

/**
 * What the page should do for this camera: say what is in the way (`blocked`),
 * ask before discarding open readings (`needs_discard`), or offer the count.
 * `visibleIds` holds the waiting readings the review list can show.
 */
export function buildStartingStockPlan(
  preflight: StartingStockPreflight,
  visibleIds: ReadonlySet<string>,
  now: Date,
): StartingStockPlan {
  const blockers = blockersFor(preflight);
  const classified = preflight.waiting.map((row) => ({
    id: row.id,
    when: sinceLabel(row.created_at, preflight.server_now),
    kind: waitingKind(row, visibleIds, now),
  }));
  const count = (kind: StartingStockWaitingKind) =>
    classified.filter((row) => row.kind === kind).length;
  // The review page filters by camera only, while a room's readings can come
  // from a camera that has since been replaced or moved.
  const onlyThisCamera = preflight.waiting.every(
    (row, index) =>
      classified[index]?.kind !== 'in_review_list' || row.camera_id === preflight.camera_id,
  );
  return {
    state:
      blockers.length > 0 ? 'blocked' : preflight.waiting_total > 0 ? 'needs_discard' : 'ready',
    roomName: preflight.room?.name ?? null,
    blockers,
    waiting: {
      total: preflight.waiting_total,
      inReviewList: count('in_review_list'),
      older: count('older'),
      processing: count('processing'),
      rows: classified.slice(0, WAITING_ROWS_SHOWN),
      reviewHref: onlyThisCamera
        ? `/inventory/review?camera=${encodeURIComponent(preflight.camera_id)}`
        : '/inventory/review',
    },
    cameras: {
      count: preflight.room_cameras.length,
      activeCount: preflight.room_cameras.filter((camera) => camera.status === 'active').length,
      pausedIds: preflight.room_cameras
        .filter((camera) => camera.status === 'paused')
        .map((camera) => camera.camera_id),
    },
    lastCountedLabel: preflight.last_confirmed_at
      ? `Last counted ${sinceLabel(preflight.last_confirmed_at, preflight.server_now)}`
      : 'Not counted yet',
    policyWarning: preflight.auto_apply_policy_bound,
    pause: pauseStatus(preflight),
  };
}

/**
 * The page's reading of the save's pause barrier (20261020040200). "Stuck"
 * requires every online unconfirmed camera to have waited three minutes, the
 * same rule the save applies before it accepts "Save anyway".
 */
export function pauseStatus(preflight: StartingStockPreflight): StartingStockPauseStatus {
  const now = Date.parse(preflight.server_now);
  const unconfirmed = preflight.room_cameras.filter(
    (camera) => camera.status === 'paused' && camera.pause_confirmed_at === null,
  );
  if (unconfirmed.length === 0) return 'confirmed';
  const online = unconfirmed.filter(
    (camera) =>
      camera.helper_last_heartbeat_at !== null &&
      now - Date.parse(camera.helper_last_heartbeat_at) < STARTING_STOCK_HELPER_ONLINE_MS,
  );
  if (online.length === 0) return 'offline';
  const everyoneWaited = online.every(
    (camera) =>
      camera.paused_at === null ||
      now - Date.parse(camera.paused_at) >= STARTING_STOCK_SAVE_ANYWAY_AFTER_MS,
  );
  return everyoneWaited ? 'stuck' : 'waiting';
}

/** "Count in boxes", or "Count each one" for an item counted one at a time. */
export function startingStockUnitLabel(
  unit: string | null | undefined,
  canonicalUnit: string | null | undefined,
): string {
  const effective = effectiveUnit(unit, canonicalUnit);
  if (effective === null || isOneToOneUnit(effective)) return 'Count each one';
  return `Count in ${pluralizeUnit(effective, 2)}`;
}

/**
 * What a person has entered for one product: a typed count, or keep the
 * recorded one. A kept row remembers what was typed, so "Count it instead"
 * brings it back.
 */
export type StartingStockDraftEntry =
  { kind: 'count'; value: string } | { kind: 'keep'; typed?: string };
export type StartingStockDraft = Readonly<Record<string, StartingStockDraftEntry>>;

type ItemRef = Pick<StartingStockTicketItem, 'inventory_item_id'>;

const storedEntrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('count'), value: z.string().max(16) }),
  z.object({ kind: z.literal('keep'), typed: z.string().max(16).optional() }),
]);

/**
 * The draft the page saved in this browser tab. Each entry is read on its own,
 * so one unreadable entry (an overlong typo) never costs the others.
 */
export function parseStoredDraft(raw: string | null): StartingStockDraft {
  if (raw === null) return {};
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
  const draft: Record<string, StartingStockDraftEntry> = {};
  for (const [itemId, value] of Object.entries(stored)) {
    const entry = storedEntrySchema.safeParse(value);
    if (entry.success) draft[itemId] = entry.data;
  }
  return draft;
}

function countedValue(entry: StartingStockDraftEntry | undefined): number | null {
  if (entry?.kind !== 'count' || !/^\d+$/.test(entry.value)) return null;
  const value = Number(entry.value);
  return value <= STARTING_STOCK_MAX_COUNT ? value : null;
}

/** Where one row stands: nothing entered, a whole-number count, kept, or something else typed. */
export function draftEntryState(
  entry: StartingStockDraftEntry | undefined,
): 'blank' | 'counted' | 'kept' | 'invalid' {
  if (entry?.kind === 'keep') return 'kept';
  if (entry === undefined || entry.value === '') return 'blank';
  return countedValue(entry) === null ? 'invalid' : 'counted';
}

/** Keeps what was entered for products still in the count. */
export function mergeDraft(
  draft: StartingStockDraft,
  items: readonly ItemRef[],
): StartingStockDraft {
  const result: Record<string, StartingStockDraftEntry> = {};
  for (const item of items) {
    const entry = draft[item.inventory_item_id];
    if (entry) result[item.inventory_item_id] = entry;
  }
  return result;
}

/**
 * Marks every product with nothing entered as "keep the recorded count". A row
 * with something typed, even a number that is not whole, is left for the person.
 */
export function keepRest(items: readonly ItemRef[], draft: StartingStockDraft): StartingStockDraft {
  const result: Record<string, StartingStockDraftEntry> = { ...draft };
  for (const item of items) {
    if (draftEntryState(draft[item.inventory_item_id]) === 'blank') {
      result[item.inventory_item_id] = { kind: 'keep' };
    }
  }
  return result;
}

/** Switches one product between keeping its recorded count and counting it. */
export function toggleKeep(draft: StartingStockDraft, itemId: string): StartingStockDraft {
  const entry = draft[itemId];
  const next: StartingStockDraftEntry =
    entry?.kind === 'keep'
      ? { kind: 'count', value: entry.typed ?? '' }
      : entry && entry.value !== ''
        ? { kind: 'keep', typed: entry.value }
        : { kind: 'keep' };
  return { ...draft, [itemId]: next };
}

export function draftProgress(
  items: readonly ItemRef[],
  draft: StartingStockDraft,
): { counted: number; kept: number; blank: number; invalid: number } {
  const progress = { counted: 0, kept: 0, blank: 0, invalid: 0 };
  for (const item of items) progress[draftEntryState(draft[item.inventory_item_id])] += 1;
  return progress;
}

/** Why Save counts is still off once the camera allows it, or null when the rows are ready. */
export function saveHint(progress: ReturnType<typeof draftProgress>): string | null {
  if (progress.blank > 0) {
    return progress.blank === 1
      ? "1 product still needs a number, or tap Not on the camera's shelf."
      : `${progress.blank} products still need a number, or tap Not on the camera's shelf.`;
  }
  if (progress.invalid > 0) {
    return progress.invalid === 1
      ? 'Fix the number marked above: a whole number, 0 or more.'
      : `Fix the ${progress.invalid} numbers marked above: whole numbers, 0 or more.`;
  }
  return progress.counted === 0 ? STARTING_STOCK_REFUSALS.countOne : null;
}

export type StartingStockCommitLine =
  | { inventory_item_id: string; counted_quantity: number }
  | { inventory_item_id: string; keep_recorded: true };

/** One line per product, or null while any product has neither a count nor a keep. */
export function buildCommitLines(
  items: readonly ItemRef[],
  draft: StartingStockDraft,
): StartingStockCommitLine[] | null {
  const lines: StartingStockCommitLine[] = [];
  for (const item of items) {
    const entry = draft[item.inventory_item_id];
    if (entry?.kind === 'keep') {
      lines.push({ inventory_item_id: item.inventory_item_id, keep_recorded: true });
      continue;
    }
    const counted = countedValue(entry);
    if (counted === null) return null;
    lines.push({ inventory_item_id: item.inventory_item_id, counted_quantity: counted });
  }
  return lines;
}

/**
 * Time left on the count, measured on the server's clock: the device clock only
 * contributes how much time passed since the ticket arrived.
 */
export function timeLeft(
  expiresAt: string,
  serverNow: string,
  receivedAtClientMs: number,
  nowClientMs: number,
): { label: string; warn: boolean; expired: boolean } {
  const remainingMs =
    Date.parse(expiresAt) - (Date.parse(serverNow) + (nowClientMs - receivedAtClientMs));
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const label = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  return { label, warn: remainingMs < STARTING_STOCK_WARN_MS, expired: remainingMs <= 0 };
}

/** The sentences the page is shown for a refused count (prefix stripped). */
export const STARTING_STOCK_REFUSALS = {
  expired: 'Time ran out. Your numbers are kept — tap Continue counting.',
  pauseUnconfirmed:
    "The camera computer hasn't confirmed it stopped watching yet. Wait a minute, then save again — your numbers are kept.",
  stockChanged:
    'Stock in this room changed, or a camera was turned back on, while you counted. Tap Continue counting — your numbers are kept; check the products that changed.',
  cameraChanged:
    'The camera or its watched area changed while you counted. Tap Continue counting — your numbers are kept.',
  itemsChanged: "The room's product list changed. Tap Continue counting — your numbers are kept.",
  countOne: "Count at least the products on the camera's shelf.",
  waiting: 'Camera readings for this room are still open. Discard them or review them first.',
} as const;

const START_BLOCKER_REFUSALS: Readonly<Record<string, string>> = {
  'conflict: put this camera in a room first': BLOCKER_COPY.no_room,
  'conflict: camera is not linked to a camera computer': BLOCKER_COPY.not_linked,
  'conflict: camera is not set up for monitoring': BLOCKER_COPY.not_monitoring,
  'conflict: choose the watched area first': BLOCKER_COPY.no_area,
  'conflict: add the products kept in this room first': BLOCKER_COPY.noItems('this room'),
  'conflict: this room has more than 500 products': BLOCKER_COPY.tooManyItems(
    'This room',
    STARTING_STOCK_MAX_LINES,
  ),
};

const PLAIN_REFUSALS: Readonly<Record<string, string>> = {
  'conflict: stock review expired': `conflict: ${STARTING_STOCK_REFUSALS.expired}`,
  'conflict: camera has not confirmed the pause': `conflict: ${STARTING_STOCK_REFUSALS.pauseUnconfirmed}`,
  'conflict: stock changed; count again': `conflict: ${STARTING_STOCK_REFUSALS.stockChanged}`,
  'conflict: camera changed; count again': `conflict: ${STARTING_STOCK_REFUSALS.cameraChanged}`,
  'conflict: watched area changed; count again': `conflict: ${STARTING_STOCK_REFUSALS.cameraChanged}`,
  'invalid: confirm every current item once': `invalid: ${STARTING_STOCK_REFUSALS.itemsChanged}`,
  'invalid: count at least one item': `invalid: ${STARTING_STOCK_REFUSALS.countOne}`,
  'conflict: review pending movements first': `conflict: ${STARTING_STOCK_REFUSALS.waiting}`,
  ...Object.fromEntries(
    Object.entries(START_BLOCKER_REFUSALS).map(([raw, sentence]) => [
      raw,
      `${raw.slice(0, raw.indexOf(':'))}: ${sentence}`,
    ]),
  ),
};

/**
 * Rewrites a starting-stock refusal from the database into plain words, keeping
 * its prefix so `fromRpcError` still picks the status. Unknown messages pass
 * through unchanged.
 */
export function plainStartingStockRefusal(message: string | null | undefined): string {
  const raw = message ?? '';
  return PLAIN_REFUSALS[raw.trim().toLowerCase()] ?? raw;
}

export type StartingStockRefusalKind =
  'expired' | 'pause_unconfirmed' | 'changed' | 'waiting' | 'blocked';

/** Which refusal a sentence shown to the page is, so the page can offer the next step. */
export function startingStockRefusalKind(sentence: string): StartingStockRefusalKind | null {
  switch (sentence) {
    case STARTING_STOCK_REFUSALS.expired:
      return 'expired';
    case STARTING_STOCK_REFUSALS.pauseUnconfirmed:
      return 'pause_unconfirmed';
    case STARTING_STOCK_REFUSALS.stockChanged:
    case STARTING_STOCK_REFUSALS.cameraChanged:
    case STARTING_STOCK_REFUSALS.itemsChanged:
      return 'changed';
    case STARTING_STOCK_REFUSALS.waiting:
      return 'waiting';
    default:
      return Object.values(START_BLOCKER_REFUSALS).includes(sentence) ? 'blocked' : null;
  }
}

/**
 * The first camera watching a room whose starting stock nobody has confirmed,
 * for setup's last step. A camera counts each change from the room's confirmed
 * numbers, so until someone counts the shelf its readings have nothing true to
 * start from. Null when every watched room is counted or no camera is assigned.
 */
export function firstUncountedCamera<Camera extends { room: { id: string } | null; state: string }>(
  cameras: readonly Camera[],
  countedRoomIds: ReadonlySet<string>,
): Camera | null {
  return (
    cameras.find(
      (camera) =>
        camera.room !== null &&
        camera.state !== 'needs_setup' &&
        !countedRoomIds.has(camera.room.id),
    ) ?? null
  );
}
