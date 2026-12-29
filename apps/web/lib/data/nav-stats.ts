import { cache } from 'react';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';

export interface NavStats {
  totalItems: number;
  /**
   * Whether `totalItems` reflects a real read. A count query failure
   * collapses `totalItems` to 0 below — that must never be read as "this org
   * tracks nothing." Telling a real facility it has no inventory is worse
   * than a stocked org briefly missing its first-run banner, so every
   * consumer of `totalItems === 0` as an empty-org signal must first check
   * this is true.
   */
  totalItemsKnown: boolean;
}

/**
 * The ONE tracked-item count in the app, shared by the dashboard and the
 * Activity page. Wrapped in React `cache()` so two readers in the same render
 * share one round-trip instead of two.
 *
 * Every page uses `totalItems` to detect a brand-new org (zero inventory) and
 * render its first-run state without a separate query — do not add a parallel
 * count on another surface. It filters out soft-deleted rows
 * (`removed_at is null`): a removed row is not stock, so it must not read as
 * tracked inventory.
 *
 * It used to also return a `quantity_on_hand < 5` "low stock" count and the AI
 * credit state; nothing read either, and the `< 5` rule was a second low-stock
 * definition outside the reorder engine, so both were dropped (2026-09-06).
 */
export const getNavStats = cache(async function getNavStats(): Promise<NavStats> {
  const supabase = await createClient();

  const totalItemsRes = await supabase
    .from('inventory_items')
    .select('id', { count: 'exact', head: true })
    .is('removed_at', null);

  if (totalItemsRes.error) {
    logger.error('nav-stats: totalItems count failed', {
      message: totalItemsRes.error.message,
    });
  }

  return {
    totalItems: totalItemsRes.count ?? 0,
    totalItemsKnown: totalItemsRes.error === null,
  };
});
