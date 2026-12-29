import type { MobileActions } from '@procuremate/shared-types';
import { z } from 'zod';

import { isVerifiedVendorOfferUrl } from '../device/vendor-offer';
import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

const identifierSchema = z.string().min(1);
const databaseIdentifierSchema = z.string().uuid();
const labelSchema = z.string().min(1);
const quantitySchema = z.number().finite().nonnegative();
const actionQuantitySchema = z.number().finite().positive();
const moneySchema = z.number().finite().nonnegative();

// Every store link the phone may open (offers, product pages, deals) parses
// through this one rule, so no payload can smuggle a non-http(s) destination.
export const verifiedOfferUrlSchema = z.string().superRefine((value, context) => {
  if (!isVerifiedVendorOfferUrl(value)) {
    context.addIssue({ code: 'custom', message: 'Offer URL is not a safe HTTP destination' });
  }
});

const mobileBuyActionSchema = z
  .object({
    id: identifierSchema,
    canonicalItemId: databaseIdentifierSchema.nullable(),
    inventoryItemId: databaseIdentifierSchema,
    recommendationId: databaseIdentifierSchema.nullable(),
    productName: labelSchema,
    buildingName: labelSchema.nullable(),
    onHand: quantitySchema,
    par: quantitySchema,
    buyQuantity: actionQuantitySchema,
    urgency: z.enum(['low', 'medium', 'high', 'critical']),
    offer: z
      .object({
        vendorName: labelSchema,
        unitPrice: moneySchema,
        landedCost: moneySchema,
        estimatedAnnualSavings: moneySchema.nullable(),
        sourceUrl: verifiedOfferUrlSchema.nullable(),
      })
      .strict()
      .nullable(),
    allowedActions: z.array(z.enum(['approve', 'dismiss'])),
  })
  .strict();

const mobileMoveActionSchema = z
  .object({
    id: identifierSchema,
    productName: labelSchema,
    buildingName: labelSchema.nullable(),
    fromItemId: databaseIdentifierSchema,
    fromRoomName: labelSchema,
    toRoomId: databaseIdentifierSchema,
    toRoomName: labelSchema,
    quantity: actionQuantitySchema,
  })
  .strict();

const mobileOrderSchema = z
  .object({
    id: databaseIdentifierSchema,
    productName: labelSchema,
    vendorName: labelSchema.nullable(),
    status: z.enum(['accepted', 'purchased', 'awaiting_receipt', 'received', 'reconciled']),
    expectedQuantity: actionQuantitySchema.nullable(),
    receivedQuantity: quantitySchema.nullable(),
    updatedAt: z.string().datetime({ offset: true }),
    allowedActions: z.array(z.literal('mark-purchased')),
  })
  .strict();

export const mobileActionsSchema: z.ZodType<MobileActions> = z
  .object({
    buys: z.array(mobileBuyActionSchema),
    moves: z.array(mobileMoveActionSchema),
    orders: z.array(mobileOrderSchema),
  })
  .strict();

export function loadActions({
  client = defaultActionsClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileActions> {
  return client.get('/api/mobile/actions', mobileActionsSchema, { signal });
}

const defaultActionsClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};
