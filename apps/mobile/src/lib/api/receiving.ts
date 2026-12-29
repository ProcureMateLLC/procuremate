import type {
  MobileReceivingCheckInResult,
  MobileReceivingDelivery,
  MobileReceivingDestination,
  MobileReceivingDetail,
  MobileReceivingLine,
  MobileReceivingPage,
  MobileReceivingStockItem,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { encodeRouteUuid } from '../navigation/route-id';
import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

const deliverySchema: z.ZodType<MobileReceivingDelivery> = z
  .object({
    id: z.string().uuid(),
    inventoryItemId: z.string().uuid(),
    productName: z.string().trim().min(1),
    expectedQuantity: z.number().int().nonnegative().nullable(),
    category: z.string().trim().min(1).nullable(),
  })
  .strict();

const stockSchema: z.ZodType<MobileReceivingStockItem> = z
  .object({
    id: z.string().uuid(),
    productName: z.string().trim().min(1),
    quantityOnHand: z.number().int().positive(),
    category: z.string().trim().min(1).nullable(),
    canPlace: z.boolean(),
  })
  .strict();

const destinationSchema: z.ZodType<MobileReceivingDestination> = z
  .object({
    id: z.string().uuid(),
    roomName: z.string().trim().min(1),
    buildingName: z.string().trim().min(1),
  })
  .strict();

const receivingRoomSchema = z
  .object({ id: z.string().uuid(), name: z.string().trim().min(1) })
  .strict()
  .nullable();

const mobileReceivingPageSchema: z.ZodType<MobileReceivingPage> = z
  .object({
    deliveries: z.array(deliverySchema),
    receivingStock: z.array(stockSchema),
    destinations: z.array(destinationSchema),
    receivingRoom: receivingRoomSchema,
  })
  .strict();

const mobileReceivingDetailSchema: z.ZodType<MobileReceivingDetail> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('delivery'), delivery: deliverySchema }).strict(),
  z
    .object({
      kind: z.literal('stock'),
      stock: stockSchema,
      destinations: z.array(destinationSchema),
      receivingRoom: receivingRoomSchema,
    })
    .strict(),
]);

export function loadReceiving({
  client = defaultReceivingClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileReceivingPage> {
  return client.get('/api/mobile/receiving', mobileReceivingPageSchema, { signal });
}

export function loadReceivingDetail(
  receivingId: string,
  { client = defaultReceivingClient, signal }: MobileReadOptions = {},
): Promise<MobileReceivingDetail> {
  return client.get(
    `/api/mobile/receiving/${encodeRouteUuid(receivingId)}`,
    mobileReceivingDetailSchema,
    { signal },
  );
}

const mobileReceivingCheckInResultSchema: z.ZodType<MobileReceivingCheckInResult> = z
  .object({
    unmatched: z.array(z.string().trim().min(1)).optional(),
    lines_applied: z.number().int().nonnegative(),
    received_matched: z.number().int().nonnegative().optional(),
  })
  .strict();

/**
 * Records what arrived. Everything lands in the Receiving room to be placed
 * afterwards, matching the web check-in.
 *
 * `requestKey` is mandatory and must be stable across retries of the SAME
 * check-in: it is claimed before the first write, so a retry of a completed
 * check-in returns the original receipt rather than stocking the pallet twice.
 * A check-in that failed part way is refused rather than retried — the server
 * says so, and the person is sent to Receiving to look before trying again.
 */
export function checkInDelivery(
  input: Readonly<{ lines: readonly MobileReceivingLine[]; requestKey: string }>,
  {
    client = defaultReceivingWriteClient,
    signal,
  }: Readonly<{
    client?: Pick<ApiClient, 'request'>;
    signal?: AbortSignal;
  }> = {},
): Promise<MobileReceivingCheckInResult> {
  return client.request('/api/mobile/receiving/check-in', mobileReceivingCheckInResultSchema, {
    body: { lines: input.lines },
    idempotencyKey: input.requestKey,
    method: 'POST',
    signal,
  });
}

const defaultReceivingClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

const defaultReceivingWriteClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
