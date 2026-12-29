import type { SupabaseClient } from '@supabase/supabase-js';
import { buildVendorInsert } from './insert-vendor';

export interface AutoGrowResult {
  added: boolean;
  skipped: boolean;
  vendor: { id: string; name: string; tier: number | null } | null;
}

/**
 * Auto-grow the vendor universe from an approved invoice.
 *
 * If the vendor name is not already in the org's vendor table, inserts it
 * with discovered_via='invoice' and no tier (tier is null until the user or
 * the research agent classifies it). Idempotent — safe to call multiple times
 * with the same name.
 *
 * Called by the invoice approve endpoint after a successful approval.
 */
export async function growVendorFromInvoice(
  supabase: SupabaseClient,
  organizationId: string,
  createdBy: string,
  vendorName: string,
): Promise<AutoGrowResult> {
  const trimmed = vendorName.trim();
  if (!trimmed) return { added: false, skipped: true, vendor: null };

  // Check if a vendor with this name already exists (case-insensitive).
  const { data: existing } = await supabase
    .from('vendors')
    .select('id, name, tier')
    .eq('organization_id', organizationId)
    .ilike('name', trimmed)
    .maybeSingle();

  if (existing) {
    return { added: false, skipped: true, vendor: existing };
  }

  const { data, error } = await supabase
    .from('vendors')
    .insert(
      buildVendorInsert({
        organizationId,
        createdBy,
        name: trimmed,
        discoveredVia: 'invoice',
        verifyBeforeOrdering: true,
        trustScore: 60,
        lastRefreshedAt: new Date().toISOString(),
      }),
    )
    .select('id, name, tier')
    .single();

  if (error) throw new Error(error.message);
  return { added: true, skipped: false, vendor: data };
}
