import type { MobileInventoryPage } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadItemVerdicts } from '@/lib/buy/reorder-board-load';
import { loadPendingReviewCounts } from '@/lib/mobile/pending-counts';
import { withTransientRetry } from '@/lib/supabase/transient-retry';
import {
  buildMobileInventoryPage,
  decodeInventoryCursor,
  mobileInventoryQuerySchema,
  type MobileInventoryFilters,
  type MobileInventoryQuery,
  type MobileInventorySourceRow,
  type ParsedMobileInventoryQuery,
} from './inventory';

type MobileInventoryClient = Pick<SupabaseClient, 'from'>;

interface OpenConflictRow {
  id: string;
  inventory_item_id: string;
  opened_at: string;
  resolved_at: string | null;
}

const INVENTORY_READ_BATCH_SIZE = 500;
const CONFLICT_READ_BATCH_SIZE = 500;

export async function loadMobileInventory(
  sb: MobileInventoryClient,
  organizationId: string,
  filters: MobileInventoryQuery,
): Promise<MobileInventoryPage> {
  const parsed = mobileInventoryQuerySchema.parse(filters);
  const presenter = presenterFilters(parsed);
  const rows = await loadAllInventoryRows(sb, organizationId);
  const [verdicts, pendingCounts, openConflictIds] = await Promise.all([
    loadItemVerdicts(sb, organizationId),
    loadPendingReviewCounts(sb, organizationId),
    loadOpenConflictIds(
      sb,
      organizationId,
      rows.map((row) => row.id),
    ),
  ]);

  return buildMobileInventoryPage({
    rows,
    verdicts,
    pendingCounts,
    openConflictIds,
    filters: presenter,
    afterId: parsed.cursor ? decodeInventoryCursor(parsed.cursor, presenter) : undefined,
    limit: parsed.limit,
  });
}

async function loadAllInventoryRows(
  sb: MobileInventoryClient,
  organizationId: string,
): Promise<MobileInventorySourceRow[]> {
  const rows: MobileInventorySourceRow[] = [];
  let cursor: string | null = null;

  for (;;) {
    const pageCursor = cursor;
    const { data, error } = await withTransientRetry(() => {
      let query = sb
        .from('inventory_items')
        .select(
          'id, canonical_item_id, display_name, unit, category, brand, quantity_on_hand, reorder_point, room_id, last_updated_at, rooms(id, name, location_id, building:locations(id, name))',
        )
        .eq('organization_id', organizationId)
        .is('removed_at', null)
        .order('id', { ascending: true })
        .limit(INVENTORY_READ_BATCH_SIZE);
      if (pageCursor) query = query.gt('id', pageCursor);
      return query;
    });
    if (error) throw new Error(error.message);

    const page = (data ?? []) as unknown as MobileInventorySourceRow[];
    rows.push(...page);
    if (page.length < INVENTORY_READ_BATCH_SIZE) return rows;
    cursor = nextKeysetCursor(page, cursor, 'Inventory');
  }
}

async function loadOpenConflictIds(
  sb: MobileInventoryClient,
  organizationId: string,
  inventoryItemIds: readonly string[],
): Promise<Map<string, string>> {
  if (inventoryItemIds.length === 0) return new Map();

  const activeInventoryIds = new Set(inventoryItemIds);
  const conflicts: OpenConflictRow[] = [];
  let cursor: string | null = null;

  for (;;) {
    let query = sb
      .from('inventory_conflicts')
      .select('id, inventory_item_id, opened_at, resolved_at')
      .eq('organization_id', organizationId)
      .is('resolved_at', null)
      .order('id', { ascending: true })
      .limit(CONFLICT_READ_BATCH_SIZE);
    if (cursor) query = query.gt('id', cursor);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const page = (data ?? []) as OpenConflictRow[];
    conflicts.push(
      ...page.filter((conflict) => activeInventoryIds.has(conflict.inventory_item_id)),
    );
    if (page.length < CONFLICT_READ_BATCH_SIZE) break;
    cursor = nextKeysetCursor(page, cursor, 'Inventory conflict');
  }

  conflicts.sort((left, right) => {
    const byOpened = right.opened_at.localeCompare(left.opened_at);
    return byOpened !== 0 ? byOpened : right.id.localeCompare(left.id);
  });

  const openConflictIds = new Map<string, string>();
  for (const conflict of conflicts) {
    if (conflict.resolved_at || openConflictIds.has(conflict.inventory_item_id)) continue;
    openConflictIds.set(conflict.inventory_item_id, conflict.id);
  }
  return openConflictIds;
}

function presenterFilters(query: ParsedMobileInventoryQuery): MobileInventoryFilters {
  return {
    ...(query.q ? { q: query.q } : {}),
    ...(query.room ? { room: query.room } : {}),
    ...(query.building ? { building: query.building } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.verdict ? { verdict: query.verdict } : {}),
    ...(query.review ? { review: query.review } : {}),
  };
}

function nextKeysetCursor(
  rows: readonly { id: string }[],
  previous: string | null,
  label: string,
): string {
  const next = rows.at(-1)?.id;
  if (!next || next === previous) {
    throw new Error(`${label} read pagination did not advance`);
  }
  return next;
}
