import type {
  MobileInventoryItem,
  MobileInventoryPage,
  MobileInventoryReviewFilter,
  MobileItemStatus,
  MobileItemVerdict,
} from '@procuremate/shared-types';
import { z } from 'zod';
import { deriveItemStatus, type ItemStatus } from '@/lib/inventory/status';

/**
 * WIRE COMPATIBILITY (PM-432): `MobileItemStatus` is deliberately still the
 * five-value union released handheld builds switch on — their status
 * presentation is an exhaustive switch with NO default branch, so an unknown
 * value like 'no_target' would render an undefined pill and crash the row.
 * Until an app release ships a tolerant default branch (and the wire enum is
 * extended), a par-less item is serialized as the calm 'plenty' — the least
 * dishonest of the five (it must NOT read critical/low against an unset
 * target). The honest 'no_target' value ships once the app handles it.
 */
function toMobileItemStatus(status: ItemStatus): MobileItemStatus {
  return status === 'no_target' ? 'plenty' : status;
}

type Relation<T> = T | T[] | null | undefined;

interface MobileInventoryBuildingRow {
  id: string;
  name: string;
}

interface MobileInventoryRoomRow {
  id: string;
  name: string;
  location_id: string;
  building: Relation<MobileInventoryBuildingRow>;
}

export interface MobileInventorySourceRow {
  id: string;
  canonical_item_id: string | null;
  display_name: string;
  unit: string | null;
  category: string | null;
  brand: string | null;
  quantity_on_hand: number;
  reorder_point: number | null;
  room_id: string | null;
  last_updated_at: string | null;
  rooms: Relation<MobileInventoryRoomRow>;
}

export interface MobileInventoryFilters {
  q?: string;
  room?: string;
  building?: string;
  status?: MobileItemStatus;
  verdict?: MobileItemVerdict;
  review?: MobileInventoryReviewFilter;
}

interface BuildMobileInventoryPageInput {
  rows: readonly MobileInventorySourceRow[];
  verdicts: ReadonlyMap<string, MobileItemVerdict>;
  pendingCounts: ReadonlyMap<string, number>;
  openConflictIds?: ReadonlyMap<string, string>;
  filters?: MobileInventoryFilters;
  afterId?: string;
  limit?: number;
}

const MAX_CURSOR_LENGTH = 1024;
const cursorStringSchema = z
  .string()
  .min(1)
  .max(MAX_CURSOR_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/);
const cursorPayloadSchema = z
  .object({
    version: z.literal(2),
    afterId: z.string().min(1).max(128),
    filterSignature: z.string().max(512),
  })
  .strict();

const cursorSchema = z
  .string()
  .max(MAX_CURSOR_LENGTH)
  .superRefine((value, context) => {
    try {
      decodeInventoryCursor(value);
    } catch {
      context.addIssue({
        code: 'custom',
        message: 'Invalid inventory cursor',
      });
    }
  });

export const mobileInventoryQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  room: z.string().uuid().optional(),
  building: z.string().uuid().optional(),
  status: z.enum(['running_low', 'getting_low', 'plenty', 'overstocked', 'help_me']).optional(),
  verdict: z.enum(['restock', 'move', 'ok']).optional(),
  review: z.enum(['needs_review', 'conflict']).optional(),
  cursor: cursorSchema.optional(),
  limit: z.coerce
    .number()
    .int()
    .positive()
    .transform((value) => Math.min(value, 100))
    .default(50),
});

export type MobileInventoryQuery = z.input<typeof mobileInventoryQuerySchema>;
export type ParsedMobileInventoryQuery = z.output<typeof mobileInventoryQuerySchema>;

export function encodeInventoryCursor(
  afterId: string,
  filters: MobileInventoryFilters = {},
): string {
  const payload = cursorPayloadSchema.parse({
    version: 2,
    afterId,
    filterSignature: inventoryFilterSignature(filters),
  });
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeInventoryCursor(
  cursor: string,
  expectedFilters?: MobileInventoryFilters,
): string {
  const raw = cursorStringSchema.parse(cursor);
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');

  z.string()
    .refine((value) => Buffer.from(decoded, 'utf8').toString('base64url') === value)
    .parse(raw);
  const payload = cursorPayloadSchema.parse(JSON.parse(decoded) as unknown);
  if (
    expectedFilters !== undefined &&
    payload.filterSignature !== inventoryFilterSignature(expectedFilters)
  ) {
    z.literal(inventoryFilterSignature(expectedFilters)).parse(payload.filterSignature);
  }

  return payload.afterId;
}

export function buildMobileInventoryPage(
  input: BuildMobileInventoryPageInput,
): MobileInventoryPage {
  const items = input.rows
    .map((row) => buildMobileInventoryItem(row, input))
    .sort((left, right) => left.id.localeCompare(right.id));
  const filtered = items.filter((item) => matchesFilters(item, input.filters));
  const afterId =
    input.afterId === undefined ? null : z.string().min(1).max(128).parse(input.afterId);
  const limit = z
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(input.limit ?? 50);
  const remaining = afterId
    ? filtered.filter((item) => item.id.localeCompare(afterId) > 0)
    : filtered;
  const pageItems = remaining.slice(0, limit);
  const lastItem = pageItems.at(-1);

  return {
    items: pageItems,
    total: filtered.length,
    nextCursor:
      remaining.length > pageItems.length && lastItem
        ? encodeInventoryCursor(lastItem.id, input.filters)
        : null,
  };
}

function inventoryFilterSignature(filters: MobileInventoryFilters | undefined): string {
  const query = filters?.q?.trim().toLocaleLowerCase('en-US');
  return JSON.stringify([
    query === '' ? null : (query ?? null),
    filters?.room ?? null,
    filters?.building ?? null,
    filters?.status ?? null,
    filters?.verdict ?? null,
    filters?.review ?? null,
  ]);
}

function buildMobileInventoryItem(
  row: MobileInventorySourceRow,
  input: BuildMobileInventoryPageInput,
): MobileInventoryItem {
  const room = soleRelation(row.rooms);
  const building = room ? soleRelation(room.building) : null;
  const status = toMobileItemStatus(
    deriveItemStatus({
      quantity_on_hand: row.quantity_on_hand,
      reorder_point: row.reorder_point,
      canonical_item_id: row.canonical_item_id,
      is_help_me: !row.canonical_item_id,
    }).status,
  );

  return {
    id: row.id,
    canonicalItemId: row.canonical_item_id,
    displayName: row.display_name,
    unit: row.unit,
    category: row.category,
    brand: row.brand,
    quantityOnHand: row.quantity_on_hand,
    par: row.reorder_point,
    status,
    verdict: input.verdicts.get(row.id) ?? 'ok',
    building:
      room && building
        ? {
            id: room.location_id,
            name: building.name,
          }
        : null,
    room: room ? { id: room.id, name: room.name } : null,
    pendingReviewCount: input.pendingCounts.get(row.id) ?? 0,
    conflictOpenId: input.openConflictIds?.get(row.id) ?? null,
    lastUpdatedAt: row.last_updated_at,
  };
}

function soleRelation<T>(relation: Relation<T>): T | null {
  if (Array.isArray(relation)) {
    return relation.length === 1 ? (relation[0] ?? null) : null;
  }
  return relation ?? null;
}

function matchesFilters(
  item: MobileInventoryItem,
  filters: MobileInventoryFilters | undefined,
): boolean {
  if (!filters) return true;

  const query = filters.q?.trim().toLowerCase();
  if (query && !item.displayName.trim().toLowerCase().includes(query)) {
    return false;
  }
  if (filters.room && item.room?.id !== filters.room) return false;
  if (filters.building && item.building?.id !== filters.building) return false;
  if (filters.status && item.status !== filters.status) return false;
  if (filters.verdict && item.verdict !== filters.verdict) return false;
  if (filters.review === 'needs_review' && item.pendingReviewCount === 0) return false;
  if (filters.review === 'conflict' && item.conflictOpenId === null) return false;
  return true;
}
