/**
 * IO shell for the handheld's recount plan (sub-project C, PM-410): the room
 * list the phone already reads (`loadMobileLocations`, which carries each
 * room's item count and reserved kind) plus the one-query-per-org freshness
 * read, handed to the pure builder. No second inventory query.
 */
import type { MobileRecountPlan } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadRoomCountFreshness } from '@/lib/inventory/count-freshness-load';
import { loadMobileLocations } from '@/lib/mobile/locations-load';
import { buildMobileRecountPlan, recountRoomsFromLocations } from './recount';

export async function loadMobileRecountPlan(
  sb: SupabaseClient,
  organizationId: string,
  now: string,
): Promise<MobileRecountPlan> {
  const [locations, freshness] = await Promise.all([
    loadMobileLocations(sb, organizationId),
    loadRoomCountFreshness(sb, organizationId, now),
  ]);
  return buildMobileRecountPlan({
    rooms: recountRoomsFromLocations(locations),
    freshness,
    generatedAt: now,
  });
}
