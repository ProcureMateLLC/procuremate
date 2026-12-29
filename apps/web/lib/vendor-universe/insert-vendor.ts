import type { Database } from '@procuremate/shared-types/database.types';

type DiscoveredVia = 'manual' | 'invoice' | 'research';

export interface NewVendorInput {
  organizationId: string;
  createdBy: string | null;
  name: string;
  discoveredVia: DiscoveredVia;
  trustScore: number;
  verifyBeforeOrdering: boolean;
  website?: string | null;
  contactEmail?: string | null;
  notes?: string | null;
  tier?: number | null;
  defaultLeadDays?: number;
  isDefault?: boolean;
  lastRefreshedAt?: string | null;
}

type VendorInsert = Database['public']['Tables']['vendors']['Insert'];

/**
 * Single source of truth for a new `vendors` row.
 *
 * Applies the shared column defaults (`default_lead_days=3`, `is_default=false`)
 * and null-coalesces the optional fields. Callers pass their own
 * `discovered_via` / `trust_score` / `verify_before_ordering`, which legitimately
 * differ by intent. Used by the Mate add-vendor tool, the settings API, and
 * engine auto-grow so the row shape stays in one place.
 */
export function buildVendorInsert(input: NewVendorInput): VendorInsert {
  const row: VendorInsert = {
    organization_id: input.organizationId,
    created_by: input.createdBy,
    name: input.name,
    website: input.website ?? null,
    contact_email: input.contactEmail ?? null,
    notes: input.notes ?? null,
    tier: input.tier ?? null,
    trust_score: input.trustScore,
    verify_before_ordering: input.verifyBeforeOrdering,
    default_lead_days: input.defaultLeadDays ?? 3,
    is_default: input.isDefault ?? false,
    discovered_via: input.discoveredVia,
  };
  if (input.lastRefreshedAt !== undefined) {
    row.last_refreshed_at = input.lastRefreshedAt;
  }
  return row;
}
