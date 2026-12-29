import { getPendingDetectionsForOrg } from '@/lib/inventory/reads';
import type { SupabaseClient } from '@supabase/supabase-js';

interface PendingCountsClient {
  from: SupabaseClient['from'];
}

/**
 * Per-item count of camera detections still waiting on a person.
 *
 * Shapes the web's single pending-detections read into the count the handheld
 * list and item detail render, rather than issuing a second query — the web
 * inventory list derives its own `pendingCount` from the same map, so the two
 * surfaces cannot disagree about how many changes an item is holding.
 */
export async function loadPendingReviewCounts(
  sb: PendingCountsClient,
  organizationId: string,
): Promise<Map<string, number>> {
  const detections = await getPendingDetectionsForOrg(sb, organizationId);
  return new Map(
    Object.entries(detections).map(([itemId, list]) => [itemId, list?.length ?? 0] as const),
  );
}
