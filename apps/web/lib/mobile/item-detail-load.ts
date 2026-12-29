import type { MobileItemDetail } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadItemVerdicts } from '@/lib/buy/reorder-board-load';
import { loadShopExtras } from '@/lib/buy/shop-extras-load';
import { loadItemTimeline } from '@/lib/inventory/timeline-load';
import { loadPendingReviewCounts } from '@/lib/mobile/pending-counts';
import { buildMobileInventoryPage, type MobileInventorySourceRow } from './inventory';
import { buildMobileItemDetail } from './item-detail';

export async function loadMobileItemDetail(
  sb: SupabaseClient<Database>,
  organizationId: string,
  itemId: string,
): Promise<MobileItemDetail | null> {
  const { data, error } = await sb
    .from('inventory_items')
    .select(
      'id, canonical_item_id, display_name, unit, category, brand, quantity_on_hand, reorder_point, room_id, last_updated_at, rooms(id, name, location_id, building:locations(id, name))',
    )
    .eq('organization_id', organizationId)
    .eq('id', itemId)
    .is('removed_at', null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;

  const row = data as unknown as MobileInventorySourceRow;
  const [verdicts, pendingCounts, conflictId, timeline, shopExtras] = await Promise.all([
    loadItemVerdicts(sb, organizationId),
    loadPendingReviewCounts(sb, organizationId),
    loadOpenConflictId(sb, organizationId, itemId),
    loadItemTimeline(sb, organizationId, itemId),
    loadShopExtras(sb, organizationId),
  ]);
  if (timeline === null) return null;

  const inventoryItem = buildMobileInventoryPage({
    rows: [row],
    verdicts,
    pendingCounts,
    openConflictIds: conflictId ? new Map([[itemId, conflictId]]) : new Map(),
    limit: 1,
  }).items[0];
  if (!inventoryItem) return null;

  const offerKey = row.canonical_item_id ?? `item:${row.id}`;
  const offer = shopExtras.get(offerKey);
  const bestOffer =
    offer?.hasVendors && offer.bestVendor
      ? {
          vendorName: offer.bestVendor,
          unitPrice: offer.min,
          sourceUrl: offer.bestUrl,
        }
      : null;

  return buildMobileItemDetail({ item: inventoryItem, timeline, bestOffer });
}

async function loadOpenConflictId(
  sb: SupabaseClient<Database>,
  organizationId: string,
  itemId: string,
): Promise<string | null> {
  const { data, error } = await sb
    .from('inventory_conflicts')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('inventory_item_id', itemId)
    .is('resolved_at', null)
    .order('opened_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data?.id ?? null;
}
