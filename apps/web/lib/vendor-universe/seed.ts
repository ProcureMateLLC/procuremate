import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { getVerticalConfig, type Vertical } from '@procuremate/shared-types';
import { discoverVendorUniverse, type VendorUniverseResult } from './research-agent';

/**
 * Verticals whose orgs are conventionally nonprofit. Used to pre-fill
 * vendor_universe_config.org_type at onboarding; the user can override.
 */
const NONPROFIT_VERTICALS: ReadonlySet<Vertical> = new Set<Vertical>([
  'homeless_shelter',
  'food_bank',
  'nonprofit',
]);

export interface OnboardingProfileForSeed {
  vertical: Vertical;
  primary_location?: string | null;
  tax_status?: string | null;
}

export interface VendorUniverseSeed {
  organization_id: string;
  locations: string[];
  what_they_buy: string[];
  org_type: string | null;
  tax_status: string | null;
}

/**
 * Derive an initial vendor_universe_config row from the org profile collected
 * during onboarding. Uses VERTICAL_CONFIGS.inventoryCategories for what_they_buy
 * and the vertical itself to infer org_type.
 */
export function deriveVendorUniverseConfig(
  organizationId: string,
  profile: OnboardingProfileForSeed,
): VendorUniverseSeed {
  const cfg = getVerticalConfig(profile.vertical);
  const location = profile.primary_location?.trim();
  const taxStatus = profile.tax_status?.trim() ?? '';
  return {
    organization_id: organizationId,
    locations: location ? [location] : ['United States'],
    what_they_buy: cfg.inventoryCategories,
    org_type: NONPROFIT_VERTICALS.has(profile.vertical) ? 'nonprofit' : 'small business',
    tax_status: taxStatus.length > 0 ? taxStatus : null,
  };
}

type Client = SupabaseClient<Database>;

/**
 * Upsert the discovered vendors into the org's vendors table, skipping
 * names that already exist (case-insensitive). Called via
 * `runVendorDiscoveryAndSeed` by both the onboarding after-callback and the
 * 6-month refresh cron so they behave identically.
 */
async function seedDiscoveredVendors(
  supabase: Client,
  organizationId: string,
  result: VendorUniverseResult,
  discoveredVia: 'onboarding' | 'manual' = 'onboarding',
): Promise<{ inserted: number; skipped: number }> {
  const all = [...result.tier1, ...result.tier2, ...result.tier3];
  if (all.length === 0) return { inserted: 0, skipped: 0 };

  const { data: existing } = await supabase
    .from('vendors')
    .select('name')
    .eq('organization_id', organizationId);

  const existingNames = new Set((existing ?? []).map((v) => v.name.toLowerCase()));
  const now = new Date().toISOString();

  const toInsert = all
    .filter((v) => !existingNames.has(v.name.toLowerCase()))
    .map((v) => ({
      organization_id: organizationId,
      name: v.name,
      website: v.website ?? null,
      tier: v.tier,
      discovered_via: discoveredVia,
      verify_before_ordering: v.verify_before_ordering,
      trust_score: v.tier === 1 ? 80 : v.tier === 2 ? 70 : 50,
      default_lead_days: v.estimated_lead_days ?? 3,
      notes: v.notes ?? (v.reason ? `Discovered: ${v.reason}` : null),
      last_refreshed_at: now,
    }));

  if (toInsert.length === 0) {
    return { inserted: 0, skipped: all.length };
  }

  const { error } = await supabase.from('vendors').insert(toInsert);
  if (error) throw error;

  return { inserted: toInsert.length, skipped: all.length - toInsert.length };
}

/**
 * End-to-end: discover vendors for the given config and insert them. Intended
 * to be called from `after()` in the onboarding confirm route (non-blocking)
 * and from the refresh cron (blocking inside its own try/catch).
 */
export async function runVendorDiscoveryAndSeed(
  supabase: Client,
  seed: VendorUniverseSeed,
  vertical: Vertical,
): Promise<{ result: VendorUniverseResult; inserted: number; skipped: number }> {
  const result = await discoverVendorUniverse(
    {
      vertical,
      locations: seed.locations,
      what_they_buy: seed.what_they_buy,
      org_type: seed.org_type,
      tax_status: seed.tax_status,
    },
    { orgId: seed.organization_id, sb: supabase },
  );
  const { inserted, skipped } = await seedDiscoveredVendors(
    supabase,
    seed.organization_id,
    result,
    'onboarding',
  );
  return { result, inserted, skipped };
}
