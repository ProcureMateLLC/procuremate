/**
 * The category series on an item page: every use of the live items that share
 * the item's category, over their whole history, so the chart can set this
 * item's usage against its category's trend. Consumption only (PM-551): moves
 * between rooms, undone changes and corrections are not stock being used.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';

interface Sb {
  from: SupabaseClient['from'];
}

/** One use, in the shape `CategoryUsageChart` reads (a negative delta). */
export interface CategoryUsageRow {
  inventory_item_id: string;
  quantity_delta: number;
  created_at: string;
}

/** The chart's "All" range reaches back to the first change, so the read is unbounded. */
const ALL_HISTORY = new Date(0).toISOString();

export async function loadCategoryUsage(
  sb: Sb,
  organizationId: string,
  category: string | null,
): Promise<CategoryUsageRow[]> {
  if (!category) return [];
  const items = await readAllPages<{ id: string }>('Inventory item', (cursor) => {
    let query = sb
      .from('inventory_items')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('category', category)
      .is('removed_at', null)
      .order('id', { ascending: true })
      .limit(KEYSET_PAGE_SIZE);
    if (cursor) query = query.gt('id', cursor);
    return query;
  });
  const consumption = await loadEligibleConsumption(sb, organizationId, {
    since: ALL_HISTORY,
    itemIds: items.map((item) => item.id),
  });
  const rows: CategoryUsageRow[] = [];
  for (const [itemId, changes] of consumption) {
    for (const change of changes) {
      rows.push({
        inventory_item_id: itemId,
        quantity_delta: change.quantityDelta,
        created_at: change.createdAt.toISOString(),
      });
    }
  }
  return rows.sort((a, b) => a.created_at.localeCompare(b.created_at));
}
