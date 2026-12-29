import { z } from 'zod';
import { posSourceContextSchema, type PosLine, type PosSnapshot } from '../contracts';

export const SQUARE_API_VERSION = '2026-09-16';
export const squareOrigins = {
  sandbox: 'https://connect.squareupsandbox.com',
  production: 'https://connect.squareup.com',
} as const;
export const squareId = z.string().regex(/^[A-Za-z0-9_-]{1,192}$/);
export const squareScopes = z.enum([
  'ORDERS_READ',
  'PAYMENTS_READ',
  'ITEMS_READ',
  'INVENTORY_READ',
  'MERCHANT_PROFILE_READ',
]);
export const squareBindingSchema = posSourceContextSchema.omit({ sourceReceiptId: true }).extend({
  provider: z.literal('square'),
  merchantId: squareId,
  environment: z.enum(['sandbox', 'production']),
  locationIds: z
    .array(squareId)
    .min(1)
    .max(10)
    .refine((v) => new Set(v).size === v.length),
  scopes: z.array(squareScopes),
});
export type SquareBinding = z.infer<typeof squareBindingSchema>;
export type SquareEligibility = PosSnapshot['eligibility'];
export interface SquareMapping {
  /** P03 verified historical variant, unit and stock pool, not a current-name match. */
  merchantId: string;
  locationId: string;
  variationId: string;
  catalogVersion: string | null;
  sourceUnit: string;
  mapping: PosLine['mapping'];
  authority: PosLine['authority'];
}
export const squareInteger = z.string().regex(/^(?:0|-?[1-9]\d{0,37})$/);
const unsigned = z.string().regex(/^(?:0|[1-9]\d{0,37})$/);
const decimal = z.string().regex(/^-?(?:0|[1-9]\d{0,37})(?:\.\d{1,18})?$/);
const instant = z.iso.datetime({ offset: true });
export const squareMoneySchema = z.object({
  amount: squareInteger.nullish(),
  currency: z.string().nullish(),
});
const unit = z.object({
  measurement_unit: z
    .object({
      custom_unit: z.object({ name: z.string(), abbreviation: z.string() }).nullish(),
      area_unit: z.string().nullish(),
      length_unit: z.string().nullish(),
      volume_unit: z.string().nullish(),
      weight_unit: z.string().nullish(),
      generic_unit: z.string().nullish(),
      time_unit: z.string().nullish(),
    })
    .nullish(),
  precision: z
    .string()
    .regex(/^[0-5]$/)
    .nullish(),
  catalog_object_id: squareId.nullish(),
  catalog_version: unsigned.nullish(),
});
export const squareLineSchema = z.object({
  uid: squareId.nullish(),
  quantity: decimal,
  quantity_unit: unit.nullish(),
  catalog_object_id: squareId.nullish(),
  catalog_version: unsigned.nullish(),
  name: z.string().nullish(),
  variation_name: z.string().nullish(),
  item_type: z.string().nullish(),
  modifiers: z.array(z.object({ uid: z.string().nullish() })).nullish(),
});
export const squareOrderSchema = z.object({
  id: squareId,
  location_id: squareId,
  state: z.enum(['OPEN', 'DRAFT', 'COMPLETED', 'CANCELED']),
  version: unsigned.nullish(),
  created_at: instant.nullish(),
  updated_at: instant.nullish(),
  closed_at: instant.nullish(),
  line_items: z.array(squareLineSchema).max(500).nullish(),
  total_money: squareMoneySchema.nullish(),
});
export const squareCountSchema = z.object({
  catalog_object_id: squareId,
  location_id: squareId,
  state: z.string(),
  quantity: decimal.nullish(),
  calculated_at: instant.nullish(),
});
export const squareRefundSchema = z.object({
  id: squareId,
  location_id: squareId,
  status: z.string(),
  amount_money: squareMoneySchema,
  created_at: instant.nullish(),
  updated_at: instant.nullish(),
});
export const squareAdjustmentSchema = z.object({
  id: squareId,
  catalog_object_id: squareId,
  catalog_object_type: z.string(),
  location_id: squareId,
  from_state: z.string(),
  to_state: z.string(),
  quantity: decimal.nullish(),
  occurred_at: instant.nullish(),
  created_at: instant.nullish(),
});
export const squareCatalogSchema = z.object({
  id: squareId,
  type: z.literal('ITEM_VARIATION'),
  version: unsigned,
  is_deleted: z.boolean().optional(),
  item_variation_data: z
    .object({
      item_id: squareId.nullish(),
      name: z.string().nullish(),
      sku: z.string().nullish(),
      measurement_unit_id: squareId.nullish(),
      track_inventory: z.boolean().nullish(),
    })
    .optional(),
});
export type SquareOrder = z.infer<typeof squareOrderSchema>;
export type SquareLine = z.infer<typeof squareLineSchema>;
export type SquareCount = z.infer<typeof squareCountSchema>;
export type SquareRefund = z.infer<typeof squareRefundSchema>;
export type SquareAdjustment = z.infer<typeof squareAdjustmentSchema>;
export type SquareFailure =
  | 'needs_reauth'
  | 'forbidden'
  | 'disconnected'
  | 'retry_later'
  | 'unavailable'
  | 'invalid_response'
  | 'scope_mismatch'
  | 'source_changed'
  | 'limit'
  | 'not_completed'
  | 'unsupported';
export class SquareReadError extends Error {
  constructor(
    readonly code: SquareFailure,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Square read unavailable: ${code}`);
    this.name = 'SquareReadError';
  }
}
export function checkSquareLocation(binding: SquareBinding, id: string) {
  if (!binding.locationIds.includes(id)) throw new SquareReadError('scope_mismatch');
}
