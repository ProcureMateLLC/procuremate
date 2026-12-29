import type {
  MobileItemBuying,
  MobilePriceSummary,
  MobileReorderBy,
  MobileStoreComparison,
  MobileStoreOffer,
  MobileWatchedStore,
  MobileWatchedStores,
  MobileWatchInput,
  MobileWatchReceipt,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { encodeRouteUuid } from '../navigation/route-id';
import { verifiedOfferUrlSchema } from './actions';
import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

/**
 * The buying half of the item detail (PM-539, PM-540), its Compare stores
 * (PM-538), and the watched-store save. The server words every fact with the
 * web's own describers; the phone checks the shape strictly and shows it.
 */

// The offers route may wait on a live store price and gives itself 30 s. The
// phone waits a little longer, so an answer the server is about to send — each
// live price a metered call — is not thrown away by the phone's own timer.
const ITEM_OFFERS_TIMEOUT_MS = 35_000;

const vendorIdSchema = z.string().uuid();
const labelSchema = z.string().min(1);
const moneySchema = z.number().finite().nonnegative();
const packSizeSchema = z.number().int().positive();

const priceSummarySchema: z.ZodType<MobilePriceSummary> = z
  .object({
    current: moneySchema,
    priceDateLabel: labelSchema.nullable(),
    vsUsualLabel: labelSchema.nullable(),
    sampleSize: z.number().int().nonnegative(),
  })
  .strict();

const reorderBySchema: z.ZodType<MobileReorderBy> = z
  .object({
    headline: labelSchema,
    summary: z.string().nullable(),
    detail: z.string(),
    rows: z.array(z.object({ label: labelSchema, value: z.string() }).strict()),
    footnote: z.string().nullable(),
    nextAction: z
      .object({ kind: z.enum(['set_target', 'check_prices']), label: labelSchema })
      .strict()
      .nullable(),
  })
  .strict();

const watchedStoreSchema: z.ZodType<MobileWatchedStore> = z
  .object({
    vendorId: vendorIdSchema,
    vendorName: labelSchema,
    unitPrice: moneySchema,
    packSize: packSizeSchema,
    packTotal: moneySchema,
    shipping: moneySchema,
    watching: z.boolean(),
    freshness: z
      .object({ label: labelSchema, detail: z.string().nullable(), failed: z.boolean() })
      .strict(),
  })
  .strict();

const watchedStoresSchema: z.ZodType<MobileWatchedStores> = z
  .object({
    stores: z.array(watchedStoreSchema),
    hiddenWatchedVendorIds: z.array(vendorIdSchema),
    canWatch: z.boolean(),
    scheduleLine: z.string(),
    costLine: z.string(),
  })
  .strict();

export const mobileItemBuyingSchema: z.ZodType<MobileItemBuying> = z
  .object({
    price: priceSummarySchema.nullable(),
    timing: z.object({ headline: labelSchema, detail: z.string() }).strict().nullable(),
    reorderBy: reorderBySchema.nullable(),
    stores: watchedStoresSchema,
  })
  .strict();

const storeOfferSchema: z.ZodType<MobileStoreOffer> = z
  .object({
    vendorId: vendorIdSchema,
    vendorName: labelSchema,
    packSize: packSizeSchema,
    packPriceCents: z.number().int().nonnegative(),
    meta: z.string().nullable(),
    best: z.boolean(),
    tooLate: z.boolean(),
    available: z.boolean().nullable(),
    orderable: z.boolean(),
    retailer: labelSchema.nullable(),
    retailerLabel: labelSchema.nullable(),
    productUrl: verifiedOfferUrlSchema.nullable(),
    suggestedPacks: z.number().int().positive(),
  })
  .strict();

export const mobileStoreComparisonSchema: z.ZodType<MobileStoreComparison> = z
  .object({
    productName: labelSchema,
    offers: z.array(storeOfferSchema),
    notes: z.array(z.string()),
    onTheWay: z.boolean(),
  })
  .strict();

export const mobileWatchReceiptSchema: z.ZodType<MobileWatchReceipt> = z
  .object({ watchedVendorIds: z.array(vendorIdSchema) })
  .strict();

type RequestOptions = Readonly<{ client?: Pick<ApiClient, 'request'>; signal?: AbortSignal }>;

export async function loadItemBuying(
  itemId: string,
  { client = defaultReadClient, signal }: MobileReadOptions = {},
): Promise<MobileItemBuying> {
  return await client.get(`${itemPath(itemId)}/buying`, mobileItemBuyingSchema, { signal });
}

/** Compare stores for the item. May ask a store for its live price (metered). */
export async function loadItemOffers(
  itemId: string,
  { client = defaultRequestClient, signal }: RequestOptions = {},
): Promise<MobileStoreComparison> {
  return await client.request(`${itemPath(itemId)}/offers`, mobileStoreComparisonSchema, {
    signal,
    timeoutMs: ITEM_OFFERS_TIMEOUT_MS,
  });
}

/**
 * Replaces the product's WHOLE watched set. Send the chosen stores plus the
 * read's `hiddenWatchedVendorIds`, or those watches are switched off. A set,
 * never a toggle, so a replayed save cannot flip a watch back.
 */
export async function saveWatchedStores(
  input: Readonly<{ itemId: string } & MobileWatchInput>,
  { client = defaultRequestClient, signal }: RequestOptions = {},
): Promise<MobileWatchReceipt> {
  return await client.request(`${itemPath(input.itemId)}/watch`, mobileWatchReceiptSchema, {
    body: { vendorIds: input.vendorIds } satisfies MobileWatchInput,
    method: 'PUT',
    signal,
  });
}

// An id that is not a route uuid is refused before anything is sent (the
// rejection is an `incompatible` problem with status 0).
function itemPath(itemId: string): string {
  return `/api/mobile/inventory/${encodeRouteUuid(itemId)}`;
}

const defaultReadClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

const defaultRequestClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
