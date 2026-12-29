import type { SupabaseClient } from '@supabase/supabase-js';
import { OPEN_STATUSES, recipientVisibilityFilter, type HubRunViewer } from './hub-run-load';

interface Sb {
  from: SupabaseClient['from'];
}

/**
 * How many stock requests are still waiting on this viewer.
 *
 * Backs the sidebar's Requests badge. The badge existed as a prop with a
 * default of 0 and no caller ever passed it, so it was permanently invisible —
 * someone at a satellite room could be blocked and the nav gave no signal.
 *
 * Deliberately a cheap `head: true` count rather than a second run of the hub
 * pipeline (which reads the whole reorder engine to find the hub room). To stay
 * in step with the Requests page it reuses that page's OWN definitions of which
 * statuses are open and which rows this viewer may see, so the two can only
 * ever disagree about presentation, never about the underlying rule.
 */
export async function loadWaitingRequestCount(
  sb: Sb,
  organizationId: string,
  viewer?: HubRunViewer,
): Promise<number> {
  let query = sb
    .from('stock_requests')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', organizationId)
    .in('status', OPEN_STATUSES);

  if (viewer?.homeLocationId) {
    query = query.or(recipientVisibilityFilter(viewer.userId, viewer.homeLocationId));
  }

  const { count, error } = await query;
  if (error) throw new Error(error.message);
  return count ?? 0;
}
