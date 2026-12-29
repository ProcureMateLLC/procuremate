import type {
  MobileInventoryItem,
  MobileInventoryPage,
  MobileItemCreateLine,
  MobileItemCreateResult,
  MobileItemDetail,
  MobileItemStatus,
  MobileItemUnitReceipt,
  MobileItemVerdict,
  MobileInventoryReviewFilter,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import { encodeRouteUuid } from '../navigation/route-id';
import type { MobileReadOptions } from './read-options';

const mobileItemStatusSchema = z.enum([
  'running_low',
  'getting_low',
  'plenty',
  'overstocked',
  'help_me',
]);
const mobileItemVerdictSchema = z.enum(['restock', 'move', 'ok']);
const mobileInventoryReviewFilterSchema = z.enum(['needs_review', 'conflict']);
const mobileInventoryReferenceSchema = z
  .object({ id: z.string().uuid(), name: z.string().min(1) })
  .strict();

const mobileInventoryItemSchema: z.ZodType<MobileInventoryItem> = z
  .object({
    id: z.string().uuid(),
    canonicalItemId: z.string().uuid().nullable(),
    displayName: z.string().min(1),
    unit: z.string().nullable(),
    category: z.string().nullable(),
    brand: z.string().nullable(),
    quantityOnHand: z.number().finite(),
    par: z.number().finite().nullable(),
    status: mobileItemStatusSchema,
    verdict: mobileItemVerdictSchema,
    building: mobileInventoryReferenceSchema.nullable(),
    room: mobileInventoryReferenceSchema.nullable(),
    pendingReviewCount: z.number().int().nonnegative(),
    conflictOpenId: z.string().uuid().nullable(),
    lastUpdatedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

export const mobileInventoryPageSchema: z.ZodType<MobileInventoryPage> = z
  .object({
    items: z.array(mobileInventoryItemSchema),
    nextCursor: z.string().min(1).nullable(),
    total: z.number().int().nonnegative(),
  })
  .strict();

const mobileItemDetailSchema: z.ZodType<MobileItemDetail> = z
  .object({
    item: mobileInventoryItemSchema,
    recentActivity: z.array(
      z
        .object({
          id: z.string().min(1),
          at: z.string().datetime({ offset: true }),
          label: z.string().min(1),
          detail: z.string().min(1),
          undoable: z.boolean().default(false),
        })
        .strict(),
    ),
    bestOffer: z
      .object({
        vendorName: z.string().min(1),
        unitPrice: z.number().finite(),
        sourceUrl: z.string().url().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

const mobileInventoryQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(200).optional(),
    room: z.string().uuid().optional(),
    building: z.string().uuid().optional(),
    status: mobileItemStatusSchema.optional(),
    verdict: mobileItemVerdictSchema.optional(),
    review: mobileInventoryReviewFilterSchema.optional(),
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.number().int().positive().max(100).optional(),
  })
  .strict();

export interface MobileInventoryQuery {
  q?: string;
  room?: string;
  building?: string;
  status?: MobileItemStatus;
  verdict?: MobileItemVerdict;
  review?: MobileInventoryReviewFilter;
  cursor?: string;
  limit?: number;
}

export function loadInventory(
  query: MobileInventoryQuery,
  { client = defaultInventoryClient, signal }: MobileReadOptions = {},
): Promise<MobileInventoryPage> {
  const parsed = mobileInventoryQuerySchema.parse(query);
  const search = new URLSearchParams();
  if (parsed.q !== undefined) search.append('q', parsed.q);
  if (parsed.room !== undefined) search.append('room', encodeRouteUuid(parsed.room));
  if (parsed.building !== undefined) search.append('building', encodeRouteUuid(parsed.building));
  if (parsed.status !== undefined) search.append('status', parsed.status);
  if (parsed.verdict !== undefined) search.append('verdict', parsed.verdict);
  if (parsed.review !== undefined) search.append('review', parsed.review);
  if (parsed.cursor !== undefined) search.append('cursor', parsed.cursor);
  if (parsed.limit !== undefined) search.append('limit', String(parsed.limit));
  const suffix = search.size === 0 ? '' : `?${search.toString()}`;
  return client.get(`/api/mobile/inventory${suffix}`, mobileInventoryPageSchema, { signal });
}

export function loadItemDetail(
  id: string,
  { client = defaultInventoryClient, signal }: MobileReadOptions = {},
): Promise<MobileItemDetail> {
  return client.get(`/api/mobile/inventory/${encodeRouteUuid(id)}`, mobileItemDetailSchema, {
    signal,
  });
}

const mobileItemCreateResultSchema: z.ZodType<MobileItemCreateResult> = z
  .object({
    lines_applied: z.number().int().nonnegative(),
    item_ids: z.array(z.string().uuid()),
  })
  .strict();

/**
 * Creates items in a specific room — the seam that lets the phone seed stock
 * where the person is standing (onboarding item capture, the Track add flow,
 * and the scan review's "add new to this room").
 *
 * `requestKey` is mandatory and must be stable across retries of the SAME add:
 * the server claims it before the first write, so a retry of a completed add
 * returns the original receipt rather than counting the shelf twice. An add
 * that failed part way is refused — the server says so, and the person is sent
 * to the room to look before typing the items again.
 */
export function createRoomItems(
  input: Readonly<{
    roomId: string;
    lines: readonly MobileItemCreateLine[];
    requestKey: string;
  }>,
  {
    client = defaultInventoryWriteClient,
    signal,
  }: Readonly<{
    client?: Pick<ApiClient, 'request'>;
    signal?: AbortSignal;
  }> = {},
): Promise<MobileItemCreateResult> {
  return client.request('/api/mobile/inventory', mobileItemCreateResultSchema, {
    body: { room_id: input.roomId, lines: input.lines },
    idempotencyKey: input.requestKey,
    method: 'POST',
    signal,
  });
}

const itemIdReceiptSchema = z.object({ id: z.string().uuid() }).strict();
const undoReceiptSchema = z.object({ correction_change_id: z.string().uuid() }).strict();

type WriteOptions = Readonly<{ client?: Pick<ApiClient, 'request'>; signal?: AbortSignal }>;

export function setStockLimit(
  input: Readonly<{ itemId: string; par: number | null }>,
  { client = defaultInventoryWriteClient, signal }: WriteOptions = {},
): Promise<{ id: string }> {
  return client.request(
    `/api/mobile/inventory/${encodeRouteUuid(input.itemId)}`,
    itemIdReceiptSchema,
    {
      method: 'PATCH',
      body: { reorder_point: input.par },
      signal,
    },
  );
}

const itemUnitReceiptSchema: z.ZodType<MobileItemUnitReceipt> = z
  .object({ id: z.string().uuid(), unit: z.string().min(1) })
  .strict();

/**
 * Sets the unit an item's count is in (a camera card's "Yes, count in bottles"
 * for an item counted one at a time). No count changes. An absolute assignment,
 * so a replay sets the same unit again and no request key is needed.
 */
export function setItemUnit(
  input: Readonly<{ itemId: string; unit: string }>,
  { client = defaultInventoryWriteClient, signal }: WriteOptions = {},
): Promise<MobileItemUnitReceipt> {
  return client.request(
    `/api/mobile/inventory/${encodeRouteUuid(input.itemId)}/unit`,
    itemUnitReceiptSchema,
    { body: { unit: input.unit }, method: 'PUT', signal },
  );
}

/**
 * Soft-removes an item. The server's RPC is a conditional transition, so a
 * retry of a completed remove comes back as a 409 rather than a second remove;
 * no request key is needed.
 */
export function removeItem(
  input: Readonly<{ itemId: string }>,
  { client = defaultInventoryWriteClient, signal }: WriteOptions = {},
): Promise<{ id: string }> {
  return client.request(
    `/api/mobile/inventory/${encodeRouteUuid(input.itemId)}`,
    itemIdReceiptSchema,
    {
      method: 'DELETE',
      signal,
    },
  );
}

/** Inverse of `removeItem`; same conditional-transition retry story. */
export function restoreItem(
  input: Readonly<{ itemId: string }>,
  { client = defaultInventoryWriteClient, signal }: WriteOptions = {},
): Promise<{ id: string }> {
  return client.request(
    `/api/mobile/inventory/${encodeRouteUuid(input.itemId)}/restore`,
    itemIdReceiptSchema,
    { body: {}, method: 'POST', signal },
  );
}

/**
 * Reverses one applied count change (PM-451). Once-only is enforced by the
 * RPC (row lock + partial unique index), so a retry is a 409, never a second
 * reversal; no request key is needed.
 */
export function undoChange(
  input: Readonly<{ changeId: string }>,
  { client = defaultInventoryWriteClient, signal }: WriteOptions = {},
): Promise<{ correction_change_id: string }> {
  return client.request(
    `/api/mobile/inventory/changes/${encodeRouteUuid(input.changeId)}/undo`,
    undoReceiptSchema,
    { body: {}, method: 'POST', signal },
  );
}

const defaultInventoryClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

const defaultInventoryWriteClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
