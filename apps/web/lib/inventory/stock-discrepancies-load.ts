/**
 * IO shell for "Count may be off" (PM-621): bounded reads, shaped into
 * `buildStockDiscrepancies`' input. Org-scoped by explicit filter and RLS; every
 * table here is readable by the org's members. Never throws: the flag is a
 * courtesy beside the inventory, and a failed read shows no flag rather than
 * breaking the page.
 *
 * - Waiting camera readings (`needs_review`), newest `READING_LIMIT`: only their
 *   stored proposal, the model's room-list answer and the gate's stamp on it,
 *   never label text.
 * - The org's newest `COMMIT_LIMIT` counts (`scan_commits`), receipts whole.
 * - Its newest `AUTOMATIC_WRITE_LIMIT` automatic camera writes of the last
 *   `AUTOMATIC_WRITE_DAYS` days (approved readings whose receipt says
 *   `autonomous` or `autonomous_drift`): only the receipt, so each item's newest
 *   one says whether it was a drift write (20261023193000).
 * - The live items those three name (on hand now, and their room).
 * - For each item, only the changes that may be a person's count after the
 *   earliest time its flag could start (`discrepancyWindows`), so a later
 *   count is never crowded out by older rows. A group of items whose read
 *   comes back full (`CHANGE_LIMIT` rows) cannot be settled: their flags are
 *   left out rather than shown stale.
 *
 * The bounds mean a difference found by a count older than the newest
 * `COMMIT_LIMIT` counts is no longer shown.
 */
import type { Database } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { COMMUTING_SOURCES } from '@/lib/review/since-reading';
import {
  buildStockDiscrepancies,
  discrepancyWindows,
  type AutomaticWriteRow,
  type DiscrepancyChangeRow,
  type ScanCommitRow,
  type StockDiscrepancy,
  type WaitingReadingRow,
} from './stock-discrepancies';

type Sb = Pick<SupabaseClient<Database>, 'from'>;

export const READING_LIMIT = 200;
export const COMMIT_LIMIT = 200;
export const AUTOMATIC_WRITE_LIMIT = 200;
export const AUTOMATIC_WRITE_DAYS = 30;
/** Items per read; each item adds one `and(...)` clause to the query string. */
export const ID_CHUNK = 50;
/** Rows per group of items; a full read means some later rows may be missing. */
export const CHANGE_LIMIT = 500;

function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < values.length; start += ID_CHUNK) {
    out.push(values.slice(start, start + ID_CHUNK));
  }
  return out;
}

export async function loadStockDiscrepancies(
  sb: Sb,
  organizationId: string,
  options: { strict?: boolean; now?: Date } = {},
): Promise<Map<string, StockDiscrepancy>> {
  try {
    const automaticSince = new Date(
      (options.now?.getTime() ?? Date.now()) - AUTOMATIC_WRITE_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    const [readingsResult, commitsResult, automaticResult] = await Promise.all([
      sb
        .from('inference_results')
        .select(
          'id, captured_at, created_at, pending_deltas, catalog_selection:summary->catalog_selection, catalog_suggestion:summary->catalog_suggestion',
        )
        .eq('organization_id', organizationId)
        .eq('status', 'needs_review')
        .order('created_at', { ascending: false })
        .limit(READING_LIMIT),
      sb
        .from('scan_commits')
        .select('room_id, created_at, receipt')
        .eq('organization_id', organizationId)
        .order('created_at', { ascending: false })
        .limit(COMMIT_LIMIT),
      sb
        .from('inference_results')
        .select('id, created_at, receipt:summary->receipt')
        .eq('organization_id', organizationId)
        .eq('status', 'approved')
        .in('summary->receipt->>acceptance', ['autonomous', 'autonomous_drift'])
        .gte('created_at', automaticSince)
        .order('created_at', { ascending: false })
        .limit(AUTOMATIC_WRITE_LIMIT),
    ]);
    if (readingsResult.error) throw new Error(readingsResult.error.message);
    if (commitsResult.error) throw new Error(commitsResult.error.message);
    if (automaticResult.error) throw new Error(automaticResult.error.message);
    const readings = (readingsResult.data ?? []) as unknown as WaitingReadingRow[];
    const commits = (commitsResult.data ?? []) as unknown as ScanCommitRow[];
    const automaticWrites = (automaticResult.data ?? []) as unknown as AutomaticWriteRow[];
    if (
      options.strict &&
      (readings.length >= READING_LIMIT ||
        commits.length >= COMMIT_LIMIT ||
        automaticWrites.length >= AUTOMATIC_WRITE_LIMIT)
    ) {
      throw new Error('Count health read incomplete; verify before using a dated plan');
    }

    const windows = discrepancyWindows({ readings, commits, automaticWrites });
    if (windows.size === 0) return new Map();
    const groups = chunks([...windows.entries()]);

    const [itemPages, changePages] = await Promise.all([
      Promise.all(
        groups.map((group) =>
          sb
            .from('inventory_items')
            .select('id, room_id, quantity_on_hand')
            .eq('organization_id', organizationId)
            .is('removed_at', null)
            .in(
              'id',
              group.map(([item]) => item),
            ),
        ),
      ),
      Promise.all(
        groups.map((group) =>
          sb
            .from('inventory_changes')
            .select(
              'inventory_item_id, created_at, source, transfer_id, inference_result_id, undo_of_change_id',
            )
            .eq('organization_id', organizationId)
            // Only rows that may be a person's count; the builder checks again.
            .is('inference_result_id', null)
            .is('transfer_id', null)
            .is('undo_of_change_id', null)
            .not('source', 'in', `(${COMMUTING_SOURCES.join(',')})`)
            .or(
              group
                .map(([item, since]) => `and(inventory_item_id.eq.${item},created_at.gt.${since})`)
                .join(','),
            )
            .order('created_at', { ascending: false })
            .limit(CHANGE_LIMIT),
        ),
      ),
    ]);
    const items = itemPages.flatMap((page) => {
      if (page.error) throw new Error(page.error.message);
      return (page.data ?? []).map((row) => ({
        id: row.id,
        room_id: row.room_id ?? null,
        quantity_on_hand: row.quantity_on_hand ?? 0,
      }));
    });
    const unsettled = new Set<string>();
    const changes: DiscrepancyChangeRow[] = changePages.flatMap((page, index) => {
      if (page.error) throw new Error(page.error.message);
      const rows = page.data ?? [];
      if (rows.length >= CHANGE_LIMIT) {
        const touched = new Set(rows.map((row) => row.inventory_item_id.toLowerCase()));
        // Newest first, so an item that came back with a row has its newest count
        // among them and is settled; one with none may have lost a later count.
        for (const [item] of groups[index] ?? []) if (!touched.has(item)) unsettled.add(item);
      }
      return rows;
    });
    const flags = buildStockDiscrepancies({ readings, items, changes, commits, automaticWrites });
    if (unsettled.size > 0) {
      if (options.strict)
        throw new Error('Count health changes incomplete; verify before planning');
      logger.warn('stock discrepancy changes truncated; leaving unsettled items unflagged', {
        subsystem: 'web:inventory',
        orgId: organizationId,
        items: unsettled.size,
      });
      for (const item of unsettled) flags.delete(item);
    }
    return flags;
  } catch (error) {
    if (options.strict) throw error;
    logger.warn('stock discrepancies unread; no count-may-be-off flags shown', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Map();
  }
}
