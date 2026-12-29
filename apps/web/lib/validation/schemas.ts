import { z } from 'zod';
import { toTitleCase } from '@/lib/text/title-case';

export const verticalSchema = z.enum([
  'homeless_shelter',
  'grocery_store',
  'pharmacy',
  'food_bank',
  'medical_clinic',
  'restaurant',
  // Foundation Spec v2 §5.2 — merged-in spec verticals.
  'nursing_home',
  'hardware',
  'nonprofit',
  'it',
  'other',
]);

export const sourceSchema = z.enum([
  'camera',
  'manual',
  'purchased',
  'grant_funded',
  'vendor_delivery',
  'internal_transfer',
  'customer_return',
  'sample',
  'return',
  'kitchen_use',
  'waste',
  'transfer',
  'unknown',
]);

export const boundingBoxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
});

export const inventoryCreateSchema = z.object({
  display_name: z.string().trim().min(1).max(200),
  canonical_item_id: z.string().uuid().optional().nullable(),
  category: z.string().optional(),
  zone_id: z.string().uuid().optional().nullable(),
  // Physical location the item lives in (Location Spec v1 §2.3). The add/scan UI
  // requires it; when omitted the gated RPC parks the item in "Unassigned".
  location_id: z.string().uuid().optional().nullable(),
  quantity_on_hand: z.number().int().min(0).default(0),
  reorder_point: z.number().int().min(0).optional().nullable(),
  unit: z.string().min(1).max(32).optional().nullable(),
  primary_vendor: z.string().min(1).max(120).optional().nullable(),
  // Product brand — feeds the Buy tab's price-research query (research.ts).
  brand: z.string().min(1).max(120).optional().nullable(),
  // Manually-entered real unit price (PM-257) — the verifiable baseline behind
  // the Reports cost surfaces. Decimal dollars; 0/absent means "no price yet".
  unit_cost: z.number().nonnegative().max(1_000_000).optional().nullable(),
  initial_source: sourceSchema.optional(),
});

// Location management (Location Spec v1 §5.4).
export const locationCreateSchema = z.object({
  name: z.string().trim().min(1).max(120).transform(toTitleCase),
  // Optional building (the "Location" tier) the room belongs to; omitted → the
  // org's default building (Location System v2 §3.6).
  building_id: z.string().uuid().optional(),
});

// Building (the "Location" tier) management (Location System v2 §3.6).
export const buildingCreateSchema = z.object({
  name: z.string().trim().min(1).max(120).transform(toTitleCase),
  address: z.string().trim().max(240).optional(),
});

// `name` is required: rename_building keeps the existing name only when given a
// real one, so an address-only PATCH (no name) would be rejected by the RPC. The
// management UI always sends the name on edit, so requiring it keeps the contract
// honest rather than exposing a path that always 422s.
export const buildingUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).transform(toTitleCase),
  address: z.string().trim().max(240).optional(),
});

/**
 * A building's structured delivery address, for retailer ordering. Separate from
 * the rename schema so an address can be saved without renaming (and vice versa).
 * Blank strings are normalized to null so a cleared field reads as "unset".
 */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => (s.length > 0 ? s : null))
    .nullable()
    .optional()
    .transform((s) => s ?? null);

export const buildingShipToSchema = z.object({
  shipToName: optionalText(120),
  addressLine1: optionalText(200),
  addressLine2: optionalText(200),
  city: optionalText(120),
  state: optionalText(60),
  postalCode: optionalText(20),
  phone: optionalText(40),
});

export const locationUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).transform(toTitleCase).optional(),
    // Move the room into a different building (Location System v2 §7 disposition).
    building_id: z.string().uuid().optional(),
  })
  .strict()
  .refine((b) => b.name !== undefined || b.building_id !== undefined, {
    message: 'Nothing to update',
  });

// Bulk move (Location System v2 §3.1): relocate every selected item to a shared
// destination room. Each item's full on-hand is transferred (one Transfer event
// per item); empty records are reassigned. Capped to keep the loop bounded.
export const inventoryBulkTransferSchema = z.object({
  item_ids: z.array(z.string().uuid()).min(1).max(200),
  to_location_id: z.string().uuid(),
});

export const inventoryAdjustSchema = z.object({
  delta: z
    .number()
    .int()
    .refine((n) => n !== 0, 'delta must be non-zero'),
  source: sourceSchema,
  notes: z.string().optional(),
});

/**
 * ResolutionProof discriminated union — mirrors the `ResolutionProof` type in
 * `lib/inventory/writes.ts` and the JSONB shape the gated RPC layer expects.
 * `user_stated` and `user_confirmed` may omit ref_id; the other kinds require it.
 */
const proofSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user_stated'), ref_id: z.string().nullable().optional() }),
  z.object({ kind: z.literal('user_confirmed'), ref_id: z.string().nullable().optional() }),
  z.object({ kind: z.literal('invoice'), ref_id: z.string() }),
  z.object({ kind: z.literal('vision_high'), ref_id: z.string() }),
  z.object({ kind: z.literal('vision_verified'), ref_id: z.string() }),
]);

const inventoryBulkChangeSchema = z.object({
  item: z.string().min(1),
  delta: z.number().int(),
  source: sourceSchema,
  proof: proofSchema.optional(),
});

export const inventoryBulkSchema = z.object({
  changes: z.array(inventoryBulkChangeSchema).min(1).max(500),
});

// Merge two duplicate SKUs (PM-253) — the loser's rows combine into the
// survivor's across every room; see lib/inventory/merge-pair.ts for the
// pair-validation this feeds.
export const inventoryMergeSchema = z.object({
  loserItemId: z.string().uuid(),
  survivorItemId: z.string().uuid(),
});

export const chatParseSchema = z.object({
  // Mirrors the 2,500-char maxLength on the "What did you get?" textarea in the
  // add-item sheet; the server cap is defense-in-depth.
  message: z.string().min(1).max(2500),
});

export const conflictResolveSchema = z.discriminatedUnion('chosen', [
  z.object({ chosen: z.literal('a') }),
  z.object({ chosen: z.literal('b') }),
  z.object({ chosen: z.literal('custom'), count: z.number().int().min(0) }),
]);

export const orgSettingSchema = z.object({
  key: z.enum([
    'recommendation.stale_window',
    'recommendation.dismiss_resurface',
    'optimization.default_mode',
    'savings.min_savings_pct',
  ]),
  value: z.unknown(),
});
