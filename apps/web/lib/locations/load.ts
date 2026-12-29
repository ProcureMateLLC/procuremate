// Loads location-aware inventory for a facility and shapes it into the
// LocationItem atoms the rollups/running-low views consume (Location Spec v1
// §4, §6). Shared by the Home and Locations screens so status derivation and
// the product/location wiring live in exactly one place.
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import { analyzeConsumption } from '@/lib/buy-agent/consumption-coverage';
import { REORDER_BY_WINDOW_DAYS } from '@/lib/buy-agent/reorder-by';
import { deriveItemStatus } from '@/lib/inventory/status';
import { categoryKeyFor } from '@/components/inventory/category-icon';
import { listInventory } from '@/lib/inventory/reads';
import { listLocations, type LocationRow } from '@/lib/locations/reads';
import type { LocationItem } from '@/lib/locations/aggregate';

type Sb = Pick<SupabaseClient, 'from'>;

// Display fallback when an item has no reorder point set, mirroring the
// dashboard's historical default so progress bars stay meaningful.
const DEFAULT_PAR = 24;

export interface LocationData {
  items: LocationItem[];
  locations: LocationRow[];
}

interface RawItem {
  id: string;
  display_name: string | null;
  category: string | null;
  unit: string | null;
  room_id: string | null;
  location: { id: string; name: string } | { id: string; name: string }[] | null;
  quantity_on_hand: number | null;
  reorder_point: number | null;
  canonical_item_id: string | null;
}

export async function loadLocationItems(sb: Sb, organizationId: string): Promise<LocationData> {
  const now = new Date();
  const since = new Date(now.getTime() - REORDER_BY_WINDOW_DAYS * 86_400_000).toISOString();
  const [rawItems, locations, consumption] = await Promise.all([
    listInventory(sb, organizationId) as Promise<RawItem[]>,
    listLocations(sb, organizationId),
    // Usage is consumption only (PM-551): moves between rooms, undone changes
    // and corrections are not stock being used.
    loadEligibleConsumption(sb, organizationId, { since, until: now.toISOString() }),
  ]);

  const liveByLocation = new Map(locations.map((l) => [l.id, l.cameraLive] as const));

  const items: LocationItem[] = rawItems.map((it) => {
    const rate = analyzeConsumption(consumption.get(it.id) ?? []).unitsPerDay;
    const { status, daysRemaining, daysLabel } = deriveItemStatus({
      quantity_on_hand: it.quantity_on_hand ?? 0,
      reorder_point: it.reorder_point,
      canonical_item_id: it.canonical_item_id,
      unitsPerDay: rate,
      is_help_me: !it.canonical_item_id,
    });
    const loc = soleRelation(it.location);
    const name = it.display_name ?? '—';
    const par = it.reorder_point && it.reorder_point > 0 ? it.reorder_point : DEFAULT_PAR;
    return {
      id: it.id,
      name,
      catKey: categoryKeyFor(it.category, it.display_name),
      category: it.category ?? null,
      unit: it.unit?.trim() ?? '',
      productKey: it.canonical_item_id ?? `name:${name.toLowerCase().trim()}`,
      canonicalItemId: it.canonical_item_id ?? null,
      locationId: it.room_id,
      locationName: loc?.name ?? 'Unassigned',
      cameraLive: it.room_id ? (liveByLocation.get(it.room_id) ?? false) : false,
      status,
      quantity: it.quantity_on_hand ?? 0,
      par,
      reorderPoint: it.reorder_point ?? null,
      daysLeft: daysRemaining,
      daysLabel,
      usagePerWeek: rate != null ? Math.round(rate * 7 * 10) / 10 : null,
    };
  });

  return { items, locations };
}

function soleRelation<T>(relation: T | T[] | null): T | null {
  if (!Array.isArray(relation)) return relation;
  return relation.length === 1 ? (relation[0] ?? null) : null;
}
