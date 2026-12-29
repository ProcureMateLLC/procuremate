/**
 * IO shell for the one definition of consumption (PM-539). Reads an org's stock
 * decreases since a window start, plus the ids of changes that were later undone,
 * and hands both to the pure selectConsumption. Every usage reader goes through
 * here (buy timing, purchase signals, the urgency sweep, reorder-by dates, the
 * item page, Locations, Inventory, Reports and par tuning), so none of them can
 * drift back to counting transfers or undone takes as usage.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import type { QuantityChange } from './burn-rate';
import { selectConsumption, type InventoryChangeRow } from './consumption';
import { loadPosConsumption } from './pos-consumption-load';

interface Sb {
  from: SupabaseClient['from'];
}

interface UndoRow {
  id: string;
  undo_of_change_id: string | null;
}

/**
 * Eligible consumption per inventory item since `since`, as burn-rate changes.
 * Without `itemIds` it reads the whole org (the Buy board, the urgency sweep);
 * with them only those rows (one item page).
 */
export async function loadEligibleConsumption(
  sb: Sb,
  organizationId: string,
  opts: { since: string; until?: string; itemIds?: readonly string[] },
): Promise<Map<string, QuantityChange[]>> {
  const itemIds = opts.itemIds ? [...opts.itemIds] : null;
  if (itemIds?.length === 0) return new Map();
  const start = z.iso.datetime({ offset: true }).parse(opts.since);
  const end = z.iso.datetime({ offset: true }).parse(opts.until ?? new Date().toISOString());
  if (Date.parse(start) >= Date.parse(end))
    throw new Error('Consumption window end must follow start');
  // Canonical UTC encoding prevents user strings becoming PostgREST filter syntax.
  const since = new Date(start).toISOString();

  const [rows, undoRows, posRows] = await Promise.all([
    readAllPages<InventoryChangeRow>('Inventory change', (cursor) => {
      let query = sb
        .from('inventory_changes')
        .select(
          'id, inventory_item_id, quantity_delta, source, transfer_id, created_at, source_effective_at, source_business_date, is_historical, consumption_subtype, consumption_eligible, consumption_context',
        )
        .eq('organization_id', organizationId)
        .lt('quantity_delta', 0)
        .or(
          `source_effective_at.gte.${since},and(source_effective_at.is.null,source_business_date.gte.${since.slice(0, 10)}),and(source_effective_at.is.null,source_business_date.is.null,is_historical.eq.false,created_at.gte.${since})`,
        );
      if (itemIds) query = query.in('inventory_item_id', itemIds);
      query = query.order('id', { ascending: true }).limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    // Effective source time and local reversal time are different timelines.
    // Keep all reversal IDs for this item scope, including older imports.
    readAllPages<UndoRow>('Inventory change', (cursor) => {
      let query = sb
        .from('inventory_changes')
        .select('id, undo_of_change_id')
        .eq('organization_id', organizationId)
        .not('undo_of_change_id', 'is', null);
      if (itemIds) query = query.in('inventory_item_id', itemIds);
      query = query.order('id', { ascending: true }).limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    loadPosConsumption(sb, organizationId),
  ]);

  const reversed = new Set<string>();
  for (const row of undoRows) {
    if (typeof row.undo_of_change_id === 'string') reversed.add(row.undo_of_change_id);
  }
  const selectedPos = itemIds
    ? posRows.filter((row) => itemIds.includes(row.inventory_item_id))
    : posRows;
  return selectConsumption([...rows, ...selectedPos], reversed, { start, end });
}

/**
 * Units each item used since `since`, under the same definition: the 30-day
 * usage the Locations board and the Inventory list show, and the burn their
 * days-left reads from.
 */
export async function loadUnitsUsed(
  sb: Sb,
  organizationId: string,
  opts: { since: string; until?: string; itemIds?: readonly string[] },
): Promise<Map<string, number>> {
  const consumption = await loadEligibleConsumption(sb, organizationId, opts);
  const used = new Map<string, number>();
  for (const [itemId, changes] of consumption) {
    used.set(
      itemId,
      changes.reduce((sum, change) => sum + Math.abs(change.quantityDelta), 0),
    );
  }
  return used;
}
