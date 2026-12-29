import type {
  MobileOrderingContext,
  MobilePlacedOrder,
  MobilePlaceOrderInput,
  MobileRetailerOrder,
  MobileRetailerOrders,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

/**
 * Checkout on the handheld (PM-537): what checkout needs before anything is
 * sent, the one call that places a store order, and the orders a store has not
 * confirmed yet — so an order whose answer never arrived stays visible instead
 * of inviting a second one.
 */

// Placing an order may reach a real store; the route gives itself 60 s. Giving
// up sooner would leave the person unsure while the order completes anyway.
const PLACE_ORDER_TIMEOUT_MS = 60_000;

const idSchema = z.string().uuid();
const labelSchema = z.string().min(1);
const centsSchema = z.number().int().nonnegative();

export const mobileOrderingContextSchema: z.ZodType<MobileOrderingContext> = z
  .object({
    open: z.boolean(),
    testMode: z.boolean(),
    buildings: z.array(
      z
        .object({ locationId: idSchema, name: labelSchema, address: labelSchema.nullable() })
        .strict(),
    ),
    stores: z.array(z.object({ retailer: labelSchema, label: labelSchema }).strict()),
  })
  .strict();

const retailerOrderSchema: z.ZodType<MobileRetailerOrder> = z
  .object({
    id: idSchema,
    storeLabel: labelSchema,
    state: z.enum(['awaiting_confirmation', 'not_confirmed']),
    requestedAt: z.string().datetime({ offset: true }),
    maxPriceCents: centsSchema,
    lines: z.array(
      z
        .object({
          productName: labelSchema,
          packs: z.number().int().positive(),
          packSize: z.number().int().positive(),
        })
        .strict(),
    ),
  })
  .strict();

export const mobileRetailerOrdersSchema: z.ZodType<MobileRetailerOrders> = z
  .object({ orders: z.array(retailerOrderSchema) })
  .strict();

export const mobilePlacedOrderSchema: z.ZodType<MobilePlacedOrder> = z
  .object({
    status: z.enum(['pending', 'placing', 'placed', 'failed', 'cancelled']),
    alreadyPlaced: z.boolean(),
  })
  .strict();

export function loadOrderingContext({
  client = defaultReadClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileOrderingContext> {
  return client.get('/api/mobile/ordering/context', mobileOrderingContextSchema, { signal });
}

export function loadRetailerOrders({
  client = defaultReadClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileRetailerOrders> {
  return client.get('/api/mobile/ordering/orders', mobileRetailerOrdersSchema, { signal });
}

/**
 * Places ONE store's order. Build `input` with `buildPlaceOrderInput`
 * (features/buy/restock-cart) from the lines the person approved, and re-send
 * the identical body on a retry: the server keys the order on its contents, so
 * the same body can never order twice. No abort signal on purpose — leaving the
 * screen must not cut off an order that may already be at the store.
 */
export function placeOrder(
  input: MobilePlaceOrderInput,
  { client = defaultRequestClient }: Readonly<{ client?: Pick<ApiClient, 'request'> }> = {},
): Promise<MobilePlacedOrder> {
  return client.request('/api/mobile/ordering/orders', mobilePlacedOrderSchema, {
    body: input,
    method: 'POST',
    timeoutMs: PLACE_ORDER_TIMEOUT_MS,
  });
}

const defaultReadClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

const defaultRequestClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
