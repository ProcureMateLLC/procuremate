/**
 * Add the product a camera reading saw to the reading's room, with the count on
 * the shelf now, and close the reading without its change. The IO half of
 * `add-to-room.ts`; called by `POST /api/inference-results/[id]/add-to-room`.
 *
 * One transaction does the write: `add_camera_reading_to_room` (migration
 * 20261012180000) creates the room row through `create_inventory_item`, sets its
 * unit to the camera's package word through `update_inventory_metadata`, and
 * closes the reading as rejected with `review_resolution = 'added_to_room'`. It
 * never merges into a row already on the list, so the shelf count is never added
 * on top of a count. That is why this does not go through `createItemsInRoom`:
 * its create runs in a transaction of its own and merges into an existing row as
 * a delta, so a lost response between the create and the close could leave the
 * reading open beside a row that already holds its change.
 *
 * Retry safety is the reading's own state machine (`needs_review` -> `rejected`,
 * checked under its row lock), so no `mobile_write_commits` key goes on top
 * (CLAUDE.md, "Every handheld write must be safe to retry"): a retry by the same
 * person is answered with the row it made, anyone else with "Already reviewed".
 *
 * Only the product name resolves outside it: `resolveOrCreateCanonical`, exactly
 * as `POST /api/inventory` and `createItemsInRoom` resolve it, with the service
 * client used only for the shared catalog insert. Every tenant read and write is
 * the caller's own RLS client, and the RPC checks `auth.uid()` itself.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { hasCapability } from '@/lib/auth/capabilities';
import { cameraCountUnchecked, oneTapHeldBack } from '@/lib/inventory/pending-inference';
import { readUndecidedInRooms } from '@/lib/inventory/reads';
import { resolveOrCreateCanonical } from '@/lib/inventory/resolve-canonical';
import { addCameraReadingToRoom, InventoryRpcError } from '@/lib/inventory/writes';
import {
  RPC_ALREADY_ON_LIST,
  RPC_ALREADY_REVIEWED,
  alreadyOnListMessage,
  planAddFromReading,
  type AddReadingRow,
} from '@/lib/review/add-to-room';
import { ReviewDecisionError, rpcRefusal } from '@/lib/review/decide';
import { scheduleReleaseHeld } from '@/lib/review/release-held';

/** A refusal this command decides itself, with the status and code the route sends. */
export class AddToRoomError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AddToRoomError';
    this.status = status;
    this.code = code;
  }
}

/** What the person is told; never a count the database did not write. */
export type AddToRoomResult =
  | {
      outcome: 'added';
      inventory_item_id: string;
      display_name: string;
      quantity_on_hand: number;
      replayed: boolean;
    }
  | {
      outcome: 'already_on_list';
      /** The row already on the list, when this session can read it. */
      inventory_item_id: string | null;
      display_name: string | null;
      /** True when that row was added after the camera saw the change. */
      added_after_reading: boolean;
      message: string;
    };

/** Ask for a real shelf count instead of writing an unchecked camera quantity. */
export const COUNT_UNCHECKED_MESSAGE =
  'The camera could not count how many moved. Count what is on the shelf now and add that number.';

/** Why the camera's own count was not written: it may be short of the shelf. */
export function countNeededMessage(roomName: string | null): string {
  const where = roomName?.trim() ? `in ${roomName.trim()}` : 'in this room';
  return `Another camera reading ${where} may be more of this product. Count what is on the shelf now and add that number.`;
}

export function addedSinceCountMessage(names: readonly string[], roomName: string | null): string {
  const name = names[0] ?? 'an item';
  const more = names.length > 1 ? ` and ${names.length - 1} more` : '';
  const room = roomName?.trim() ? roomName.trim() : 'this room';
  return `You added ${name}${more} to ${room} after this reading. If it is this product, close this without changing any count. If not, count what is on the shelf now and add that number.`;
}

export const ADD_NOT_AVAILABLE_MESSAGE =
  'Adding from the camera card is not available yet. Use “Not tracked yet? Add it” for now.';

interface AddInput {
  organizationId: string;
  vertical: string;
  userId: string;
  resultId: string;
  displayName: string;
  quantityOnShelf: number;
  /** The count is the camera's own reach (the one-tap add), not one the person typed. */
  countFromCamera?: boolean;
}

interface ReadingRecord extends AddReadingRow {
  source_room_id: string | null;
  captured_at: string;
  created_at: string | null;
}

type Client = SupabaseClient<Database>;

async function readReading(sb: Client, input: AddInput): Promise<ReadingRecord | null> {
  const { data, error } = await sb
    .from('inference_results')
    .select('status, reviewed_by, summary, pending_deltas, source_room_id, captured_at, created_at')
    .eq('id', input.resultId)
    .eq('organization_id', input.organizationId)
    .maybeSingle();
  if (error) throw rpcRefusal(error);
  return data;
}

async function readRow(sb: Client, organizationId: string, id: string) {
  const { data, error } = await sb
    .from('inventory_items')
    .select('id, display_name, quantity_on_hand, created_at')
    .eq('id', id)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw rpcRefusal(error);
  return data;
}

/** The earlier of the Helper's capture time and the cloud's receipt. */
function readingTime(reading: ReadingRecord): number {
  const times = [reading.captured_at, reading.created_at]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  return times.length > 0 ? Math.min(...times) : Number.NaN;
}

async function replayed(sb: Client, input: AddInput, itemId: string): Promise<AddToRoomResult> {
  const row = await readRow(sb, input.organizationId, itemId);
  return {
    outcome: 'added',
    inventory_item_id: itemId,
    // What the database holds, not what this retry typed.
    display_name: row?.display_name ?? input.displayName,
    quantity_on_hand: row?.quantity_on_hand ?? input.quantityOnShelf,
    replayed: true,
  };
}

async function alreadyOnList(
  sb: Client,
  input: AddInput,
  reading: ReadingRecord,
  existingId: string | null,
  roomName: string | null,
): Promise<AddToRoomResult> {
  const row = existingId ? await readRow(sb, input.organizationId, existingId) : null;
  const created = row ? Date.parse(row.created_at) : Number.NaN;
  const seen = readingTime(reading);
  const addedAfterReading = Number.isFinite(created) && Number.isFinite(seen) && created > seen;
  return {
    outcome: 'already_on_list',
    inventory_item_id: row?.id ?? null,
    display_name: row?.display_name ?? null,
    added_after_reading: addedAfterReading,
    message: alreadyOnListMessage({
      name: row?.display_name ?? null,
      roomName,
      addedAfterReading,
    }),
  };
}

/**
 * Add the reading's product to its room. Resolves with what happened; every
 * refusal throws `AddToRoomError` (decided here) or `ReviewDecisionError` (the
 * RPC's own refusal, through the same plain-language table as a review).
 */
export async function addReadingToRoom(
  sb: Client,
  service: Client,
  input: AddInput,
): Promise<AddToRoomResult> {
  const reading = await readReading(sb, input);
  // RLS answers a missing and a cross-organization id alike, so this is no
  // existence oracle.
  if (!reading) throw new AddToRoomError(404, 'not_found', 'Detection not found');

  const [visionAccept, inventoryCreate, inventoryAdjust, room] = await Promise.all([
    hasCapability(sb, input.userId, 'vision.accept'),
    hasCapability(sb, input.userId, 'inventory.create'),
    hasCapability(sb, input.userId, 'inventory.adjust'),
    reading.source_room_id
      ? sb
          .from('rooms')
          .select('name')
          .eq('id', reading.source_room_id)
          .eq('organization_id', input.organizationId)
          .maybeSingle()
          .then(({ data, error }) => {
            if (error) throw rpcRefusal(error);
            return data;
          })
      : Promise.resolve(null),
  ]);
  const plan = planAddFromReading(reading, {
    userId: input.userId,
    capabilities: { visionAccept, inventoryCreate, inventoryAdjust },
    room,
  });
  if (plan.kind === 'replay') return replayed(sb, input, plan.itemId);
  if (plan.kind === 'refuse') throw rpcRefusal({ message: plan.message });

  if (input.countFromCamera && cameraCountUnchecked(reading.summary)) {
    throw new AddToRoomError(409, 'count_needed', COUNT_UNCHECKED_MESSAGE);
  }

  // The camera's own count covers its own reach only. The card offered it
  // because no other reading of the room was waiting, but one may have arrived
  // since the page was read: ask again, over a fresh read, before anything is
  // resolved or written. An unknown list holds the count back too.
  if (input.countFromCamera) {
    const seenAt = readingTime(reading);
    if (!Number.isFinite(seenAt)) {
      throw new AddToRoomError(409, 'count_needed', countNeededMessage(room?.name ?? null));
    }
    const undecided = reading.source_room_id
      ? await readUndecidedInRooms(sb, input.organizationId, [reading.source_room_id])
      : null;
    if (
      oneTapHeldBack(input.resultId, reading.source_room_id, undecided, {
        capturedAt: reading.captured_at,
        receivedAt: reading.created_at,
        now: Date.now(),
      })
    ) {
      throw new AddToRoomError(409, 'count_needed', countNeededMessage(room?.name ?? null));
    }
    const { data: added, error } = await sb
      .from('inventory_items')
      .select('id, display_name, created_at')
      .eq('organization_id', input.organizationId)
      .eq('room_id', reading.source_room_id!)
      .is('removed_at', null)
      .gt('created_at', new Date(seenAt).toISOString())
      .order('created_at')
      .limit(3);
    if (error) throw rpcRefusal(error);
    if (added?.length) {
      throw new AddToRoomError(
        409,
        'count_needed',
        addedSinceCountMessage(
          added.map((item) => item.display_name),
          room?.name ?? null,
        ),
      );
    }
  }

  // A new shared product takes the camera's package word as its unit; an
  // existing one keeps its unit (it is shared across organizations), and the
  // room row's own unit is set to the package word by the RPC.
  const canonical = await resolveOrCreateCanonical(sb, service, {
    vertical: input.vertical,
    displayName: input.displayName,
    unit: plan.packageType,
    orgId: input.organizationId,
  });

  try {
    const itemId = await addCameraReadingToRoom(sb, {
      resultId: input.resultId,
      canonicalItemId: canonical.id,
      displayName: input.displayName,
      quantity: input.quantityOnShelf,
    });
    scheduleReleaseHeld(input.organizationId, input.resultId, [itemId]);
    return {
      outcome: 'added',
      inventory_item_id: itemId,
      display_name: input.displayName,
      quantity_on_hand: input.quantityOnShelf,
      replayed: false,
    };
  } catch (error) {
    if (!(error instanceof InventoryRpcError)) throw error;
    const message = error.message.trim().toLowerCase();
    if (message === RPC_ALREADY_ON_LIST) {
      const existingId = /^[0-9a-f-]{36}$/i.test(error.details ?? '') ? error.details : null;
      return alreadyOnList(sb, input, reading, existingId, room?.name ?? null);
    }
    if (message === RPC_ALREADY_REVIEWED) {
      // Two tabs, or a retry that crossed the first request: if this person's
      // own add closed it, answer with that row.
      const now = await readReading(sb, input);
      const again = now
        ? planAddFromReading(now, {
            userId: input.userId,
            capabilities: { visionAccept, inventoryCreate, inventoryAdjust },
            room,
          })
        : null;
      if (again?.kind === 'replay') return replayed(sb, input, again.itemId);
      throw new ReviewDecisionError('already_reviewed', 'Already reviewed');
    }
    // Deployed ahead of its migration: PostgREST has no such function yet.
    if (error.code === 'PGRST202') {
      throw new AddToRoomError(503, 'not_available', ADD_NOT_AVAILABLE_MESSAGE);
    }
    throw rpcRefusal(error);
  }
}
