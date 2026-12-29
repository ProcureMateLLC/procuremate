// Building (the "Location" tier) management writes — gated RPC wrappers
// (Location System v2 §3.6). A building holds rooms; deleting one requires its
// rooms be moved/removed first (enforced in delete_building).
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

type Sb = Pick<SupabaseClient, 'rpc'>;

function unwrap<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data as T;
}

/** Structured shipping address for a building — what a retailer order ships to. */
export interface BuildingShipTo {
  shipToName: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  phone: string | null;
}

/**
 * Persist a building's delivery address. Written directly (not via RPC) because
 * `locations` has an org-scoped UPDATE policy for authenticated (migration 0071),
 * and the `.eq('organization_id', ...)` keeps the write inside the caller's org
 * even though RLS already enforces it.
 */
export async function updateBuildingShipTo(
  sb: SupabaseClient<Database>,
  id: string,
  organizationId: string,
  shipTo: BuildingShipTo,
): Promise<void> {
  const { error } = await sb
    .from('locations')
    .update({
      ship_to_name: shipTo.shipToName,
      address_line1: shipTo.addressLine1,
      address_line2: shipTo.addressLine2,
      city: shipTo.city,
      state: shipTo.state,
      postal_code: shipTo.postalCode,
      phone: shipTo.phone,
    })
    .eq('id', id)
    .eq('organization_id', organizationId);
  if (error) throw error;
}

export async function createBuilding(sb: Sb, name: string, address?: string): Promise<string> {
  return unwrap(
    await sb.rpc('create_building', { p_name: name, ...(address ? { p_address: address } : {}) }),
  );
}

export async function renameBuilding(
  sb: Sb,
  id: string,
  name: string,
  address?: string,
): Promise<void> {
  unwrap(
    await sb.rpc('rename_building', {
      p_id: id,
      p_name: name,
      ...(address !== undefined ? { p_address: address } : {}),
    }),
  );
}

export async function deleteBuilding(sb: Sb, id: string): Promise<void> {
  unwrap(await sb.rpc('delete_building', { p_id: id }));
}
