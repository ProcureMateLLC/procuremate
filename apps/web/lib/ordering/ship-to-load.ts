import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { ShipTo } from './provider';

/**
 * A building as a shipping destination. `shipTo` is non-null only when every
 * field both ordering APIs require is present; an incomplete building is still
 * listed (so the UI can prompt the user to finish its address) but cannot be
 * selected for an order.
 */
/** The current (possibly partial) address fields, for prefilling an edit form. */
interface ShipToDraft {
  shipToName: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  state: string;
  postalCode: string;
  phone: string;
}

export interface ShipToOption {
  locationId: string;
  name: string;
  shipTo: ShipTo | null;
  complete: boolean;
  /** Raw current values (empty strings when unset) so the UI can prefill edits. */
  draft: ShipToDraft;
}

type Sb = SupabaseClient<Database>;

/** Trim to a non-empty string, or null. */
function clean(v: string | null): string | null {
  const t = (v ?? '').trim();
  return t.length > 0 ? t : null;
}

export async function loadShipToOptions(sb: Sb, organizationId: string): Promise<ShipToOption[]> {
  const { data, error } = await sb
    .from('locations')
    .select('id, name, ship_to_name, address_line1, address_line2, city, state, postal_code, phone')
    .eq('organization_id', organizationId)
    .order('name', { ascending: true });

  if (error) throw error;

  return (data ?? []).map((r) => {
    // ship_to_name is optional (falls back to the building name); everything
    // else is mandatory for a shippable address.
    const line1 = clean(r.address_line1);
    const city = clean(r.city);
    const state = clean(r.state);
    const postalCode = clean(r.postal_code);
    const phone = clean(r.phone);
    const name = clean(r.ship_to_name) ?? clean(r.name) ?? '';

    const complete = Boolean(name && line1 && city && state && postalCode && phone);

    return {
      locationId: r.id,
      name: clean(r.name) ?? name,
      complete,
      shipTo: complete
        ? {
            name,
            line1: line1!,
            line2: clean(r.address_line2),
            city: city!,
            state: state!,
            postalCode: postalCode!,
            phone: phone!,
          }
        : null,
      draft: {
        shipToName: clean(r.ship_to_name) ?? '',
        addressLine1: line1 ?? '',
        addressLine2: clean(r.address_line2) ?? '',
        city: city ?? '',
        state: state ?? '',
        postalCode: postalCode ?? '',
        phone: phone ?? '',
      },
    };
  });
}
