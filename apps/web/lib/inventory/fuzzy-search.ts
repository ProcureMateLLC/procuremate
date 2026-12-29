import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeItemName } from './normalize';

/** Minimal client surface this module needs (the chat route passes the full client). */
interface SbRpc {
  rpc: SupabaseClient['rpc'];
}

export interface InventoryHit {
  id: string;
  display_name: string;
  category: string | null;
  quantity_on_hand: number;
  reorder_point: number | null;
  unit: string | null;
  /** Room name from the item's location, or null when unset. */
  location: string | null;
  /** Camera zone label, or null when unset. */
  zone: string | null;
}

interface FuzzyRow extends InventoryHit {
  score: number;
}

interface LocationItem {
  id: string;
  display_name: string;
  quantity_on_hand: number;
  unit: string | null;
  category: string | null;
}

export interface LocationItems {
  matched: boolean;
  locationName: string | null;
  items: LocationItem[];
  /** Populated only when matched === false: the org's actual room names. */
  available: string[];
}

/**
 * Forward fuzzy item search. Normalizes the query (spacing/plural) then ranks by
 * trigram similarity in Postgres, returning location-enriched hits. Reads only.
 */
export async function searchInventoryFuzzy(
  sb: SbRpc,
  organizationId: string,
  query: string,
  opts: { limit?: number } = {},
): Promise<{ items: InventoryHit[] }> {
  const q = query.trim();
  if (!q) throw new Error('query is required');
  const { data, error } = await sb.rpc('search_inventory_fuzzy', {
    p_org: organizationId,
    p_query: normalizeItemName(q),
    p_limit: opts.limit ?? 20,
  });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as FuzzyRow[];
  return {
    items: rows.map((r) => ({
      id: r.id,
      display_name: r.display_name,
      category: r.category,
      quantity_on_hand: r.quantity_on_hand,
      reorder_point: r.reorder_point,
      unit: r.unit,
      location: r.location,
      zone: r.zone,
    })),
  };
}

/**
 * Reverse lookup: items stored in a fuzzy-matched room. On no room match the
 * payload's `available` lists the org's actual rooms so the caller self-corrects.
 */
export async function itemsInLocation(
  sb: SbRpc,
  organizationId: string,
  location: string,
  opts: { limit?: number } = {},
): Promise<LocationItems> {
  const loc = location.trim();
  if (!loc) throw new Error('location is required');
  const { data, error } = await sb.rpc('items_in_location', {
    p_org: organizationId,
    p_location: loc,
    p_limit: opts.limit ?? 50,
  });
  if (error) throw new Error(error.message);
  // The RPC always returns a jsonb object on success; a null here is a contract
  // violation worth surfacing rather than passing an untyped `any` through.
  if (!data) throw new Error('items_in_location returned no data');
  return data as LocationItems;
}
