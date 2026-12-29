/**
 * IO shell for the live low-stock alert: when do we refresh it?
 *
 * About 28 code paths write counts (manual adjust, scans, usage, transfers, deliveries,
 * undo, Argus, the handheld, camera decisions and autonomous camera writes) and others
 * change targets. Rather than threading a call through each, `/api/cron/low-stock-sweep`
 * runs every minute and refreshes every organization whose stock or targets changed in
 * the last few minutes (`refreshLowStockForRecentChanges`). Writes that change what is
 * short without writing a count (removing or restoring an item, moving a room, the
 * alert switch) call `scheduleLowStockRefresh`; review decisions refresh it through
 * `scheduleReviewNoticeRefresh`. A refresh is idempotent, so overlap costs nothing.
 */
import { after } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { logger } from '@/lib/logger';
import { refreshLowStockNotice } from '@/lib/notifications/write';
import { createServiceRoleClient } from '@/lib/supabase/service';

type Sb = Pick<SupabaseClient<Database>, 'from'>;

/**
 * How far back the sweep looks. Three runs' worth, so a skipped or late cron run never
 * loses a change; a refresh that finds nothing new rewrites nothing.
 */
export const LOW_STOCK_SWEEP_LOOKBACK_MS = 3 * 60_000;
/** Bound one run: most minutes touch a handful of organizations. */
export const LOW_STOCK_SWEEP_MAX_ORGS = 50;
/** Past the cap, this many slots go round the rest so nobody waits for the daily cron. */
export const LOW_STOCK_SWEEP_ROTATING_SLOTS = 10;
/**
 * The newest changes read per table. Both reads filter on a time column alone, which
 * no index serves today (`inventory_changes(created_at)`,
 * `inventory_items(last_updated_at)` would; left for a later migration).
 */
const READ_LIMIT = 1000;

/**
 * Which organizations to refresh this minute: the most recently changed first, and
 * past the cap a rotating window over the rest, so a busy minute delays the overflow
 * by a few minutes instead of skipping it.
 */
export function pickLowStockSweepBatch(
  recentFirst: readonly string[],
  minute: number,
): { batch: string[]; capped: boolean } {
  const orgIds = [...new Set(recentFirst)];
  if (orgIds.length <= LOW_STOCK_SWEEP_MAX_ORGS) return { batch: orgIds, capped: false };
  const head = orgIds.slice(0, LOW_STOCK_SWEEP_MAX_ORGS - LOW_STOCK_SWEEP_ROTATING_SLOTS);
  const rest = orgIds.slice(head.length);
  const start = (minute * LOW_STOCK_SWEEP_ROTATING_SLOTS) % rest.length;
  const rotated = [...rest.slice(start), ...rest.slice(0, start)];
  return { batch: [...head, ...rotated.slice(0, LOW_STOCK_SWEEP_ROTATING_SLOTS)], capped: true };
}

/**
 * Refresh the alert for organizations whose counts (`inventory_changes`) or item
 * records (`inventory_items.last_updated_at`, which the target and metadata writes
 * stamp) changed since `now - lookback`, newest change first. Returns how many it
 * refreshed and whether it hit the cap. Throws if either read fails: the cron reports
 * that run as failed.
 */
export async function refreshLowStockForRecentChanges(
  service: Sb,
  input: { now: Date; appUrl?: string },
): Promise<{ organizations: number; capped: boolean }> {
  const since = new Date(input.now.getTime() - LOW_STOCK_SWEEP_LOOKBACK_MS).toISOString();
  const [changes, items] = await Promise.all([
    service
      .from('inventory_changes')
      .select('organization_id, created_at')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(READ_LIMIT),
    service
      .from('inventory_items')
      .select('organization_id, last_updated_at')
      .gte('last_updated_at', since)
      .order('last_updated_at', { ascending: false })
      .limit(READ_LIMIT),
  ]);
  if (changes.error) throw new Error(changes.error.message);
  if (items.error) throw new Error(items.error.message);
  const recent = [
    ...(changes.data ?? []).map((row) => ({ orgId: row.organization_id, at: row.created_at })),
    ...(items.data ?? []).map((row) => ({ orgId: row.organization_id, at: row.last_updated_at })),
  ]
    .filter((row): row is { orgId: string; at: string } => typeof row.orgId === 'string')
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.orgId.localeCompare(b.orgId));
  const { batch, capped } = pickLowStockSweepBatch(
    recent.map((row) => row.orgId),
    Math.floor(input.now.getTime() / 60_000),
  );
  for (const orgId of batch) {
    await refreshLowStockNotice(service, orgId, { now: input.now, appUrl: input.appUrl });
  }
  if (capped) {
    logger.warn('low-stock sweep: more organizations changed than one run refreshes', {
      changed: new Set(recent.map((row) => row.orgId)).size,
      cap: LOW_STOCK_SWEEP_MAX_ORGS,
    });
  }
  return { organizations: batch.length, capped };
}

/**
 * Refresh one organization's alert after the response (`after()`), for changes the
 * sweep cannot see: an item removed or restored, a room moved, the alert switch.
 * Never throws; outside a request scope `after()` throws, which is logged. The service
 * role is used only inside the notification writer, keyed by the organization the
 * caller already acted for, exactly like `scheduleReviewNoticeRefresh`.
 */
export function scheduleLowStockRefresh(organizationId: string): void {
  try {
    after(() => refreshLowStockNotice(createServiceRoleClient(), organizationId));
  } catch (err) {
    logger.warn('low-stock refresh not scheduled', {
      organization_id: organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
