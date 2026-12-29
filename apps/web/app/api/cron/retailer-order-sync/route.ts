import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import {
  applyProviderState,
  loadStaleOrders,
  markOrderNotPlaced,
  markOrderPlaced,
} from '@/lib/ordering/orders-load';
import { advanceRecsForTarget } from '@/lib/ordering/webhook-apply';
import { getProvider } from '@/lib/ordering/providers';
import { orderingEnabled, zincApiKey } from '@/lib/ordering/config';
import { mapProviderStatus, type RecLifecycleTarget } from '@/lib/ordering/status';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * POST /api/cron/retailer-order-sync
 *
 * Reconciles pending orders and sends whose provider id was lost. After ten
 * minutes without a write, the original request has ended; an exact key lookup
 * can recover its order or confirm that nothing was placed. Lookup failures
 * leave the send uncertain and checkout continues to block duplicate purchases.
 * Scheduled in vercel.json.
 */

const STALE_AFTER_MS = 10 * 60 * 1000; // Give webhooks 10 minutes to arrive first.
const MAX_PER_RUN = 100;

export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `retailer-order-sync:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  if (!orderingEnabled()) return ok({ skipped: 'ordering not configured' });

  return withCronMonitor('retailer-order-sync', async () => {
    const sb = createServiceRoleClient();
    const cutoff = new Date(Date.now() - STALE_AFTER_MS).toISOString();
    const stale = await loadStaleOrders(sb, cutoff, MAX_PER_RUN + 1);

    // If we hit the cap, say so rather than silently truncating coverage.
    const capped = stale.length > MAX_PER_RUN;
    const batch = capped ? stale.slice(0, MAX_PER_RUN) : stale;
    if (capped) {
      logger.warn('retailer-order-sync: more stale orders than the per-run cap', {
        subsystem: 'web:ordering',
        cap: MAX_PER_RUN,
      });
    }

    const provider = getProvider('zinc');
    const ctx = { apiKey: zincApiKey(), externalRef: null };
    let reconciled = 0;
    let failed = 0;

    for (const order of batch) {
      try {
        let state;
        if (order.providerOrderId) {
          state = await provider.getOrder(order.providerOrderId, ctx);
        } else {
          const found = await provider.findByIdempotencyKey(order.idempotencyKey, ctx);
          if (!found) {
            if (order.existenceConfirmed) {
              throw new Error(
                'Provider previously confirmed this order exists, but lookup found no match',
              );
            }
            if (await markOrderNotPlaced(sb, order)) reconciled += 1;
            continue;
          }
          state = found.state;
          await markOrderPlaced(
            sb,
            order.id,
            {
              providerOrderId: found.providerOrderId,
              status: state.status,
              alreadyExists: true,
            },
            mapProviderStatus(state.status),
          );
        }
        const status = mapProviderStatus(state.status);
        await applyProviderState(sb, order.id, status, state);

        // Advance recs through the SAME helper the webhook uses — no re-implemented
        // rule. A failed/cancelled order reverts; tracking on a live order moves it
        // in-transit. advanceRecsForTarget throws on RPC error, so a failed move
        // does NOT count as reconciled below.
        let target: RecLifecycleTarget = null;
        if (status === 'failed' || status === 'cancelled') target = 'revert';
        else if (state.tracking.length > 0) target = 'awaiting_receipt';
        await advanceRecsForTarget(sb, order, target);

        reconciled += 1;
      } catch (err) {
        // Per-order failure must not abort the sweep.
        failed += 1;
        logger.warn('retailer-order-sync: order reconcile failed', {
          subsystem: 'web:ordering',
          order_id: order.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return ok({ scanned: batch.length, reconciled, failed, capped });
  });
}

// Vercel Cron invokes scheduled paths with GET — alias so the schedule works.
export { POST as GET };
