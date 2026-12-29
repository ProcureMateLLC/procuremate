import type { MobileLocationsResponse } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadItemVerdicts } from '@/lib/buy/reorder-board-load';
import { listBuildings } from '@/lib/locations/building-reads';
import { buildLocationRollups } from '@/lib/locations/aggregate';
import { loadLocationItems } from '@/lib/locations/load';
import { buildMobileLocations } from './locations';

type MobileLocationsClient = Pick<SupabaseClient, 'from'>;

export async function loadMobileLocations(
  sb: MobileLocationsClient,
  organizationId: string,
): Promise<MobileLocationsResponse> {
  const [locationData, buildings, verdicts] = await Promise.all([
    loadLocationItems(sb, organizationId),
    listBuildings(sb, organizationId),
    loadItemVerdicts(sb, organizationId),
  ]);
  const rollups = buildLocationRollups(locationData.items, locationData.locations, verdicts);

  return buildMobileLocations({
    buildings,
    locations: locationData.locations,
    rollups,
  });
}
