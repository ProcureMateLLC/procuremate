/**
 * The rules for adding the product a camera reading saw to the reading's room
 * (`add_camera_reading_to_room`, migration 20261012180000). Pure: the IO is
 * `add-to-room-command.ts`.
 *
 * The database decides everything again under its own locks. The plan exists so
 * the web refuses a reading the RPC would refuse BEFORE it resolves the product
 * name: that step can create a shared catalog entry every organization in the
 * vertical sees, and a refused add must not leave one behind. The plan mirrors
 * the RPC's refusals in the RPC's own words, so the command can put them through
 * the same plain-language table (`rpcRefusal`) as the RPC's.
 */

import { z } from 'zod';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import { isReservedRoomName } from '@/lib/locations/reserved';

/**
 * The person's answer: the item's name and how many are on the shelf now.
 * `count_from_camera` says the count is the camera's own (the one-tap add), so
 * the command checks again that no other waiting reading may be of the product.
 */
export const addToRoomBodySchema = z
  .object({
    display_name: z.string().trim().min(1).max(200),
    quantity_on_shelf: z.number().int().min(0).max(MAX_INFERENCE_DELTA_QUANTITY),
    count_from_camera: z.boolean().optional(),
  })
  .strict();

/** The camera's package words (`apply_semantic_camera_result`'s evidence check). */
const PACKAGE_TYPES = new Set(['bag', 'bottle', 'box', 'can', 'carton', 'jar', 'packet', 'each']);

/**
 * Mirrors `camera_attribution.require_reviewable` in
 * 20261023193000_camera_autonomous_drift.sql (from 20261018190000). These reasons let a person
 * answer; anything else needs setup or a stock check first.
 */
export const REVIEWABLE_REASONS = new Set([
  'action_unknown',
  'product_identity_ambiguous',
  'product_size_unreadable',
  'semantic_policy_not_accepted',
  'product_identity_unreviewed',
  'stock_count_unobserved',
  'earlier_movement_unresolved',
  'quantity_state_conflict',
  'stock_changed_after_observation',
  'possible_recorded_duplicate',
]);

export const RPC_ALREADY_REVIEWED = 'conflict: result not awaiting review';
export const RPC_NEEDS_SETUP = 'conflict: camera review requires setup or a current stock check';
export const RPC_ROOM_UNAVAILABLE = 'conflict: result source room unavailable';
export const RPC_NOT_A_PRODUCT_READING =
  'invalid: only a camera product reading can be added to the room';
export const RPC_ALREADY_ON_LIST = 'conflict: product already on room list';

/** The reading as the caller's own session reads it. */
export interface AddReadingRow {
  status: string | null;
  reviewed_by: string | null;
  summary: unknown;
  pending_deltas: unknown;
}

export interface AddPlanContext {
  userId: string;
  capabilities: { visionAccept: boolean; inventoryCreate: boolean; inventoryAdjust: boolean };
  /** The reading's room as the session reads it; null when it is gone. */
  room: { name: string } | null;
}

export type AddPlan =
  | { kind: 'add'; packageType: string }
  | { kind: 'replay'; itemId: string }
  /** `message` is the RPC's own message for the same refusal. */
  | { kind: 'refuse'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The package word of a camera product reading the RPC will take, or null. */
function packageOfAddableReading(row: AddReadingRow): string | null {
  const summary = isRecord(row.summary) ? row.summary : null;
  if (summary?.contract !== 'semantic-v1') return null;
  const semantic = isRecord(summary.semantic) ? summary.semantic : null;
  const product = semantic && isRecord(semantic.product) ? semantic.product : null;
  const packageType = product?.package_type;
  if (typeof packageType !== 'string' || !PACKAGE_TYPES.has(packageType)) return null;
  const pending = row.pending_deltas;
  if (!Array.isArray(pending) || pending.length !== 1) return null;
  const only: unknown = pending[0];
  if (!isRecord(only)) return null;
  if (only.inventory_item_id !== undefined && only.inventory_item_id !== null) return null;
  return packageType;
}

/** What the add would do with this reading, refusing in the RPC's order. */
export function planAddFromReading(row: AddReadingRow, context: AddPlanContext): AddPlan {
  if (!context.capabilities.visionAccept)
    return { kind: 'refuse', message: 'forbidden: capability' };
  const summary = isRecord(row.summary) ? row.summary : {};
  const addedId = summary.added_inventory_item_id;
  if (
    row.status === 'rejected' &&
    summary.review_resolution === 'added_to_room' &&
    row.reviewed_by === context.userId &&
    typeof addedId === 'string' &&
    UUID.test(addedId)
  ) {
    return { kind: 'replay', itemId: addedId };
  }
  if (row.status !== 'needs_review') return { kind: 'refuse', message: RPC_ALREADY_REVIEWED };
  if (!context.capabilities.inventoryCreate || !context.capabilities.inventoryAdjust) {
    return { kind: 'refuse', message: 'forbidden: capability' };
  }
  const reason = summary.review_reason;
  if (typeof reason === 'string' && reason !== '' && !REVIEWABLE_REASONS.has(reason)) {
    return { kind: 'refuse', message: RPC_NEEDS_SETUP };
  }
  const packageType = packageOfAddableReading(row);
  if (!packageType) return { kind: 'refuse', message: RPC_NOT_A_PRODUCT_READING };
  if (!context.room || isReservedRoomName(context.room.name)) {
    return { kind: 'refuse', message: RPC_ROOM_UNAVAILABLE };
  }
  return { kind: 'add', packageType };
}

/**
 * The answer when the product is already on the room's list. A row added after
 * the camera saw this change already holds it in its count; any older row is the
 * product the camera missed, so the person picks it instead.
 */
export function alreadyOnListMessage(args: {
  name: string | null;
  roomName: string | null;
  addedAfterReading: boolean;
}): string {
  const given = args.name?.trim();
  const name = given === undefined || given === '' ? 'This product' : given;
  if (args.addedAfterReading) {
    return `You added ${name} after this change, so its count already includes it. Choose Nothing changed.`;
  }
  const room = args.roomName?.trim() ? `${args.roomName.trim()}’s` : 'this room’s';
  return `${name} is already on ${room} list. Pick it in the list below.`;
}
