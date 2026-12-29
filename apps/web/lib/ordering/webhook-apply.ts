import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { applyProviderState, findOrderByProviderId } from './orders-load';
import { mapProviderStatus, recTargetForEvent, type RecLifecycleTarget } from './status';
import type { ProviderContext } from './provider';
import { getProvider } from './providers';
import { logger } from '@/lib/logger';
import type { ZincWebhookPayload } from './webhook';

type Sb = SupabaseClient<Database>;

/**
 * Applies a verified Zinc webhook event to our stored order and its linked
 * recommendations.
 *
 * The lifecycle move is chosen by `recTargetForEvent`, which encodes the one
 * rule that matters most: `order.delivered` advances NOTHING. Counts move only
 * on the human Receiving check-in. This function must never touch inventory.
 */
export async function applyZincEvent(
  sb: Sb,
  payload: ZincWebhookPayload,
  ctx: ProviderContext,
): Promise<void> {
  const order = await findOrderByProviderId(sb, payload.order_id);
  if (!order) {
    // An event for an order we never stored (or that belongs to another
    // integration). Nothing to do — but record it so it is not silently lost.
    logger.warn('ordering: webhook for unknown order', {
      subsystem: 'web:ordering',
      provider_order_id: payload.order_id,
      event: payload.event,
    });
    return;
  }

  // Refresh full order state from the provider so totals and tracking are the
  // provider's truth, not the webhook's abbreviated `data` blob.
  const provider = getProvider('zinc');
  const state = await provider.getOrder(payload.order_id, ctx);
  await applyProviderState(sb, order.id, mapProviderStatus(state.status), state);

  const target = recTargetForEvent(payload.event);
  // applyProviderState commits the order and purchase lifecycle together.
  // Delivery still requires human check-in; tracking is the only next step here.
  if (target === null || target === 'purchased') return;

  await advanceRecsForTarget(sb, order, target);
}

/**
 * Advances the recommendations linked to an order for a given lifecycle target.
 * The SINGLE place this decision lives — both the webhook (event-driven) and the
 * poll cron (backstop) call it, so they can never drift.
 *
 * `purchased`/null do nothing (the place route already handles `purchased`, and
 * `delivered`/`started` are inert). The two moves are service-role, idempotent
 * RPCs (a no-op when the rec isn't in the expected state), so a retry is safe.
 * Errors are NOT swallowed: a dropped move strands the rec — the `revert` case
 * would leave the item stuck "on the way" with no way to re-order (a dead end).
 * Throwing lets the caller (webhook/cron) leave the work un-acked for retry.
 */
export async function advanceRecsForTarget(
  sb: Sb,
  order: { id: string; organizationId: string; lines: { recommendationId: string | null }[] },
  target: RecLifecycleTarget,
): Promise<void> {
  if (target === null || target === 'purchased') return;
  let lines = order.lines;
  // Reconciliation may have just created purchase records for unlinked items.
  // Read those links before advancing them, including after a placement crash.
  if (lines.some((line) => line.recommendationId === null)) {
    const { data, error } = await sb
      .from('retailer_order_lines')
      .select('recommendation_id')
      .eq('retailer_order_id', order.id);
    if (error) throw error;
    lines = (data ?? []).map((line) => ({ recommendationId: line.recommendation_id }));
  }
  const rpc =
    target === 'awaiting_receipt'
      ? 'rec_lifecycle_mark_in_transit'
      : 'rec_lifecycle_revert_ordered';
  for (const line of lines) {
    if (!line.recommendationId) continue;
    const { error } = await sb.rpc(rpc, {
      p_rec: line.recommendationId,
      p_org: order.organizationId,
    });
    if (error) {
      throw new Error(`${rpc} failed for rec ${line.recommendationId}: ${error.message}`);
    }
  }
}
