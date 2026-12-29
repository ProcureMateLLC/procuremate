import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { ReviewHold } from '@/lib/inventory/pending-inference';
import { logger } from '@/lib/logger';
import { withTransientRetry } from '@/lib/supabase/transient-retry';

export interface ReviewHoldsClient {
  /** A minimal read client without RPC retains the advisory no-holds fallback. */
  rpc?: SupabaseClient<Database>['rpc'];
}

/**
 * The database's current holds, shared by queue pages and single-reading loads.
 * Never throws: a failed advisory read leaves approval's database guard in charge.
 * Only the page loader knows where a blocking reading sits in its filtered queue.
 */
export async function readReviewHolds(
  sb: ReviewHoldsClient,
  organizationId: string,
  resultIds: string[],
  pageOf: (resultId: string) => number | null = () => null,
): Promise<Map<string, ReviewHold[]>> {
  if (resultIds.length === 0) return new Map();
  if (resultIds.length > 50) {
    logger.warn('camera review holds skipped; more than 50 readings requested', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      readings: resultIds.length,
    });
    return new Map();
  }
  if (typeof sb.rpc !== 'function') return new Map();
  try {
    const { data, error } = await withTransientRetry(() =>
      sb.rpc!('camera_review_holds', { p_result_ids: resultIds }),
    );
    if (error) throw new Error(error.message);
    const holds = new Map<string, ReviewHold[]>();
    for (const row of data ?? []) {
      if (row.hold !== 'superseded' && row.hold !== 'earlier_waiting') continue;
      const list = holds.get(row.result_id) ?? [];
      list.push({
        inventoryItemId: row.inventory_item_id,
        kind: row.hold,
        blockingResultId: row.blocking_result_id ?? null,
        blockingPage: row.blocking_result_id ? pageOf(row.blocking_result_id) : null,
      });
      holds.set(row.result_id, list);
    }
    return holds;
  } catch (e) {
    logger.warn('camera review holds unread; cards show no hold before the tap', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      readings: resultIds.length,
      error: e instanceof Error ? e.message : String(e),
    });
    return new Map();
  }
}
