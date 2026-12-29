/**
 * The usage the Reports hub and the Usage report count: every eligible
 * consumption event since `since` (PM-551), so moves between rooms, undone
 * changes and corrections are never reported as stock used. Each event carries
 * its item's name, category and unit cost for the per-item lists and the spend
 * estimate. Removed items keep their labels: their past use still happened.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import {
  analyzeConsumptionWindow,
  type ConsumptionMetadata,
} from '@/lib/buy-agent/consumption-coverage';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';

interface Sb {
  from: SupabaseClient['from'];
}

export interface UsageEvent {
  itemId: string;
  /** Units used, as a positive number. */
  units: number;
  createdAt: Date;
  name: string | null;
  category: string | null;
  unitCost: number | null;
  usage?: ConsumptionMetadata;
}

interface ItemLabel {
  id: string;
  display_name: string | null;
  category: string | null;
  unit_cost: number | null;
}

/** Ids per label read, so a long `in` list stays well inside a URL. */
const LABEL_ID_CHUNK = 100;

export async function loadUsageEvents(
  sb: Sb,
  organizationId: string,
  since: string,
  until = new Date().toISOString(),
): Promise<UsageEvent[]> {
  const consumption = await loadEligibleConsumption(sb, organizationId, { since, until });
  const labels = await loadItemLabels(sb, organizationId, [...consumption.keys()]);
  const events: UsageEvent[] = [];
  for (const [itemId, changes] of consumption) {
    const label = labels.get(itemId);
    for (const change of changes) {
      events.push({
        itemId,
        units: Math.abs(change.quantityDelta),
        createdAt: change.createdAt,
        name: label?.display_name ?? null,
        category: label?.category ?? null,
        unitCost: label?.unit_cost ?? null,
        usage: change.usage,
      });
    }
  }
  return events;
}

export function analyzeUsageEvents(events: readonly UsageEvent[], start: Date, end: Date) {
  return analyzeConsumptionWindow(
    events.map((e) => ({
      quantityDelta: -e.units,
      createdAt: e.createdAt,
      usage: e.usage,
    })),
    start,
    end,
  );
}

/** An absent series in either period has unknown coverage, not verified zero use. */
export function comparableUsagePeriods(
  events: readonly UsageEvent[],
  start: Date,
  split: Date,
  end: Date,
): boolean {
  const current = new Set(
    events.filter((e) => e.createdAt >= split && e.createdAt < end).map((e) => e.itemId),
  );
  const previous = new Set(
    events.filter((e) => e.createdAt >= start && e.createdAt < split).map((e) => e.itemId),
  );
  return (
    current.size > 0 &&
    current.size === previous.size &&
    [...current].every((id) => previous.has(id)) &&
    analyzeUsageEvents(events, split, end).status === 'complete' &&
    analyzeUsageEvents(events, start, split).status === 'complete'
  );
}

async function loadItemLabels(
  sb: Sb,
  organizationId: string,
  itemIds: readonly string[],
): Promise<Map<string, ItemLabel>> {
  const labels = new Map<string, ItemLabel>();
  for (let start = 0; start < itemIds.length; start += LABEL_ID_CHUNK) {
    const chunk = itemIds.slice(start, start + LABEL_ID_CHUNK);
    const rows = await readAllPages<ItemLabel>('Inventory item', (cursor) => {
      let query = sb
        .from('inventory_items')
        .select('id, display_name, category, unit_cost')
        .eq('organization_id', organizationId)
        .in('id', chunk)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    });
    for (const row of rows) labels.set(row.id, row);
  }
  return labels;
}
