import type {
  MobileBuyAgainLine,
  MobileDealGroup,
  MobileDealItem,
  MobileShopping,
  MobileStoreSearch,
  MobileStoreSearchOffer,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { verifiedOfferUrlSchema } from './actions';
import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

/**
 * The Buy landing's "Buy again" and "Deals" (PM-541), and "Search other stores".
 * Every word and date is worked out on the server; the phone only checks the
 * shape, strictly, so a payload it does not understand is refused rather than
 * half-shown.
 */

// Search runs one paid Zinc call per store in parallel, and the route may take
// up to 60 s. A shorter phone timeout would throw away an answer already paid for.
const STORE_SEARCH_TIMEOUT_MS = 60_000;

const itemIdSchema = z.string().uuid();
const labelSchema = z.string().min(1);
const moneySchema = z.number().finite().nonnegative();

const buyAgainLineSchema: z.ZodType<MobileBuyAgainLine> = z
  .object({
    inventoryItemId: itemIdSchema,
    productName: labelSchema,
    vendorName: labelSchema.nullable(),
    reason: labelSchema,
    unitPrice: moneySchema,
  })
  .strict();

const dealItemSchema: z.ZodType<MobileDealItem> = z
  .object({
    inventoryItemId: itemIdSchema,
    productName: labelSchema,
    reason: labelSchema,
    currentPrice: moneySchema.nullable(),
    priceDateLabel: labelSchema.nullable(),
  })
  .strict();

const dealGroupSchema: z.ZodType<MobileDealGroup> = z
  .object({
    title: labelSchema,
    blurb: z.string(),
    items: z.array(dealItemSchema),
  })
  .strict();

export const mobileShoppingSchema: z.ZodType<MobileShopping> = z
  .object({
    buyAgain: z.array(buyAgainLineSchema),
    deals: z.array(dealGroupSchema),
  })
  .strict();

const storeSearchOfferSchema: z.ZodType<MobileStoreSearchOffer> = z
  .object({
    retailer: labelSchema,
    retailerLabel: labelSchema,
    title: labelSchema,
    brand: labelSchema.nullable(),
    imageUrl: verifiedOfferUrlSchema.nullable(),
    unitPrice: moneySchema,
    packPrice: moneySchema,
    packSize: z.number().int().positive().nullable(),
    shipping: moneySchema.nullable(),
    productUrl: verifiedOfferUrlSchema,
  })
  .strict();

export const mobileStoreSearchSchema: z.ZodType<MobileStoreSearch> = z
  .object({
    query: z.string(),
    searchedRetailers: z.number().int().nonnegative(),
    offers: z.array(storeSearchOfferSchema),
  })
  .strict();

export function loadShopping({
  client = defaultReadClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileShopping> {
  return client.get('/api/mobile/buy/shopping', mobileShoppingSchema, { signal });
}

/**
 * Searches the stores ProcureMate can order from for a product the workspace
 * does not stock yet. Owners and managers only, and each search spends AI
 * credit — so it runs behind a deliberate button, never on a keystroke.
 */
export function searchOtherStores(
  query: string,
  {
    client = defaultWriteClient,
    signal,
    onPartial,
  }: Readonly<{
    client?: Pick<ApiClient, 'request'>;
    signal?: AbortSignal;
    onPartial?: (partial: boolean) => void;
  }> = {},
): Promise<MobileStoreSearch> {
  return client.request('/api/buy/product-search', mobileStoreSearchSchema, {
    body: { q: query },
    method: 'POST',
    signal,
    timeoutMs: STORE_SEARCH_TIMEOUT_MS,
    ...(onPartial
      ? {
          onResponseHeaders: (headers: Headers) =>
            onPartial(headers.get('X-ProcureMate-Search-Status') === 'partial'),
        }
      : {}),
  });
}

const defaultReadClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

const defaultWriteClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
