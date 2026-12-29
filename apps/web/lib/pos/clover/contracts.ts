import { z } from 'zod';
import { posSourceContextSchema, type PosLine, type PosSnapshot } from '../contracts';

export const CLOVER_API_VERSION = 'platform-v3-oauth-v2';
export const cloverId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
export const cloverEnvironment = z.enum(['sandbox', 'north_america', 'europe', 'latin_america']);
export const cloverOrigins = {
  sandbox: 'https://apisandbox.dev.clover.com',
  north_america: 'https://api.clover.com',
  europe: 'https://api.eu.clover.com',
  latin_america: 'https://api.la.clover.com',
} as const;

/** P14 authenticates this server-side binding. Provider payloads cannot select it. */
export const cloverBindingSchema = posSourceContextSchema.omit({ sourceReceiptId: true }).extend({
  provider: z.literal('clover'),
  merchantId: cloverId,
  environment: cloverEnvironment,
  grants: z.strictObject({ orders: z.boolean(), payments: z.boolean(), inventory: z.boolean() }),
});
export type CloverBinding = z.infer<typeof cloverBindingSchema>;
export type CloverEligibility = PosSnapshot['eligibility'];
export interface CloverMapping {
  /** Supplied by P03 after exact merchant/item/unit verification. No name matching here. */
  merchantId: string;
  itemId: string;
  sourceUnit: string;
  mapping: PosLine['mapping'];
  authority: PosLine['authority'];
}

// Numeric JSON lexemes become strings in read.ts before any JS number rounding.
export const cloverInteger = z.string().regex(/^(?:0|-?[1-9]\d{0,37})$/);
export const cloverDecimal = z.string().regex(/^-?(?:0|[1-9]\d{0,37})(?:\.\d{1,18})?$/);
const name = z.string().min(1).max(200);
// Clover's documented ordinary items use an empty unitName. Empty is unknown,
// never one item or a base unit.
const unitName = z
  .string()
  .max(200)
  .transform((value) => value.trim() || null);
export const cloverOrderSchema = z.object({
  id: cloverId,
  merchant: z.object({ id: cloverId }).optional(),
  paymentState: z.string(),
  state: z.string().nullish(),
  createdTime: cloverInteger.nullish(),
  modifiedTime: cloverInteger,
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullish(),
  total: cloverInteger.nullish(),
  deletedTimestamp: cloverInteger.nullish(),
});
export const cloverLineSchema = z.object({
  id: cloverId,
  item: z.object({ id: cloverId }).nullish(),
  name: name.nullish(),
  quantitySold: cloverDecimal.nullish(),
  unitQty: cloverInteger.nullish(),
  unitName: unitName.nullish(),
  modifications: z.array(z.object({ id: cloverId })).optional(),
  refunded: z.boolean().optional(),
});
export const cloverItemSchema = z.object({
  id: cloverId,
  name: name.nullish(),
  modifiedTime: cloverInteger.nullish(),
  priceType: z.enum(['FIXED', 'VARIABLE', 'PER_UNIT']).nullish(),
  unitName: unitName.nullish(),
});
export const cloverRefundSchema = z.object({
  id: cloverId,
  orderRef: z.object({ id: cloverId }).nullish(),
  amount: cloverInteger.nullish(),
  createdTime: cloverInteger.nullish(),
  voided: z.boolean().optional(),
});
export const cloverStockSchema = z.object({
  item: z.object({ id: cloverId }),
  quantity: cloverDecimal.nullish(),
  modifiedTime: cloverInteger,
});
export type CloverOrder = z.infer<typeof cloverOrderSchema>;
export type CloverLine = z.infer<typeof cloverLineSchema>;

export type CloverFailure =
  | 'needs_reauth'
  | 'forbidden'
  | 'disconnected'
  | 'retry_later'
  | 'unavailable'
  | 'invalid_response'
  | 'scope_mismatch'
  | 'source_changed'
  | 'limit'
  | 'not_completed';
export class CloverReadError extends Error {
  constructor(
    readonly code: CloverFailure,
    readonly retryAfterMs: number | null = null,
  ) {
    // Never expose URLs, response bodies, tokens or user/provider-supplied strings.
    super(`Clover read unavailable: ${code}`);
    this.name = 'CloverReadError';
  }
}

export function cloverInstant(value: string | null | undefined): string | null {
  if (value == null || !/^\d{1,15}$/.test(value)) return null;
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= 8640000000000000
    ? new Date(ms).toISOString()
    : null;
}
