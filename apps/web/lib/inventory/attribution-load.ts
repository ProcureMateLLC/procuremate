/**
 * IO shell for per-item accountability (PM-266 Phase 4). Reads this item's
 * out-flow (negative inventory_changes) with a recorded actor and rolls it up by
 * person for the pure `attribution` view-model. Internal-transfer legs are
 * excluded — moving stock between rooms isn't "taking it out of stock". Org-scoped
 * by explicit filter + RLS. Returns null when the item isn't in the caller's org,
 * so the route can answer 404.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { actorName, type Embed, type UserEmbed } from '@/lib/supabase/embed';
import { sortByOutflow, type Attribution } from './attribution';

interface Sb {
  from: SupabaseClient['from'];
}

interface OutflowRow {
  quantity_delta: number;
  transfer_id: string | null;
  actor: Embed<UserEmbed>;
}

export async function loadItemAttribution(
  sb: Sb,
  organizationId: string,
  itemId: string,
): Promise<Attribution | null> {
  const { data: item, error: itemErr } = await sb
    .from('inventory_items')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('id', itemId)
    .is('removed_at', null)
    .maybeSingle();
  if (itemErr) throw new Error(itemErr.message);
  if (!item) return null;

  const { data, error } = await sb
    .from('inventory_changes')
    .select('quantity_delta, transfer_id, actor:users(name, email)')
    .eq('organization_id', organizationId)
    .eq('inventory_item_id', itemId)
    .lt('quantity_delta', 0)
    .limit(1000);
  if (error) throw new Error(error.message);

  const byName = new Map<string, number>();
  for (const c of (data ?? []) as unknown as OutflowRow[]) {
    if (c.transfer_id) continue; // internal move, not a removal
    const name = actorName(c.actor);
    if (!name) continue; // system/camera writes have no person to attribute
    byName.set(name, (byName.get(name) ?? 0) + Math.abs(c.quantity_delta));
  }

  const byPerson = sortByOutflow(
    [...byName.entries()].map(([name, outUnits]) => ({ actorName: name, outUnits })),
  );
  // flaggedItems is the org-level shrinkage concept; the per-item view only needs
  // byPerson, which the "Removed by" card renders.
  return { byPerson, flaggedItems: [] };
}
