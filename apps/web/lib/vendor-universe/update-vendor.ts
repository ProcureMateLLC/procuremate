/**
 * Editing a vendor: the one seam behind PATCH /api/vendors/[id] and Argus's
 * `edit-vendor` action, so the route and the chat can never drift about which
 * columns a patch may touch or what the write does. Its own module rather than
 * `manage-http.ts`, which is the HTTP layer — every export there takes a
 * NextRequest and answers a NextResponse. This is the same split
 * `insert-vendor.ts` already makes for the add side.
 *
 * The permission gate stays with the callers, as it does for the other Phase 1
 * extractions: the route checks `vendor.manage` before it calls, and the action
 * declares that same key on its tool so the turn loop and the confirm route
 * enforce it.
 */
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

type Sb = SupabaseClient<Database>;

/**
 * The columns a patch may touch — PATCH /api/vendors/[id]'s own body schema,
 * moved here whole so both surfaces validate identically.
 */
export const vendorPatchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  website: z.string().url().nullable().optional(),
  contact_email: z.string().email().nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  trust_score: z.number().int().min(0).max(100).optional(),
  default_lead_days: z.number().int().min(0).max(90).optional(),
  is_default: z.boolean().optional(),
  // Vendor universe fields — managed by the savings engine / Mate AI
  tier: z
    .union([z.literal(1), z.literal(2), z.literal(3)])
    .nullable()
    .optional(),
  verify_before_ordering: z.boolean().optional(),
});
export type VendorPatch = z.infer<typeof vendorPatchSchema>;

/** Every editable column plus the id: what a patch writes, read back. */
// `as const` is load-bearing: supabase-js types the returned row from the
// literal column list, so a widened `string` would hand back an untyped row.
export const VENDOR_EDIT_COLUMNS =
  'id, name, website, contact_email, notes, trust_score, default_lead_days, is_default, tier, verify_before_ordering' as const;

export interface VendorEditRow {
  id: string;
  name: string;
  website: string | null;
  contact_email: string | null;
  notes: string | null;
  trust_score: number;
  default_lead_days: number;
  is_default: boolean;
  tier: number | null;
  verify_before_ordering: boolean;
}

/** A patch a person can fix: the route answers 400 with this message. */
export class VendorUpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VendorUpdateError';
  }
}

/**
 * The database's own refusal, carrying PostgREST's error object verbatim so
 * each caller can read its `code`: the route hands it to `failInternal` (which
 * keeps the pg_code Sentry tag), the action turns a 23505 into "that name is
 * already taken" instead of a bare "temporary failure".
 */
export class VendorUpdateFault extends Error {
  constructor(readonly dbError: unknown) {
    super('vendor update failed');
    this.name = 'VendorUpdateFault';
  }
}

export const EMPTY_PATCH_MESSAGE = 'Nothing to update';

/** A patch with no fields would stamp `updated_at` on a row nobody changed. */
export function assertPatchNotEmpty(patch: VendorPatch): void {
  if (Object.keys(patch).length === 0) throw new VendorUpdateError(EMPTY_PATCH_MESSAGE);
}

/** One vendor with every editable column, or null when it is not this org's. */
export async function loadVendorForEdit(
  sb: Sb,
  organizationId: string,
  vendorId: string,
): Promise<VendorEditRow | null> {
  const { data, error } = await sb
    .from('vendors')
    .select(VENDOR_EDIT_COLUMNS)
    .eq('organization_id', organizationId)
    .eq('id', vendorId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

/** Apply a patch to one vendor, org-scoped, and return the row as it now stands. */
export async function updateVendorRow(
  sb: Sb,
  organizationId: string,
  vendorId: string,
  patch: VendorPatch,
): Promise<VendorEditRow> {
  assertPatchNotEmpty(patch);
  const { data, error } = await sb
    .from('vendors')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', vendorId)
    .eq('organization_id', organizationId)
    .select(VENDOR_EDIT_COLUMNS)
    .single();
  if (error) throw new VendorUpdateFault(error);
  return data;
}
