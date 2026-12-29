import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { RetailerOrderStatus } from '@/lib/ordering/status';

/**
 * The retailer-side execution behind a recommendation once it has been ordered:
 * the provider order id, its status, tracking, and any failure reason. This is
 * the "what the store actually did" layer the Orders tab shows on top of the
 * recommendation lifecycle. One rec = one item = at most one order line.
 */
export interface OrderExecution {
  providerOrderId: string | null;
  status: RetailerOrderStatus;
  retailer: string;
  trackingNumber: string | null;
  carrier: string | null;
  estimatedDelivery: string | null;
  errorMessage: string | null;
  /** The provider's failure code (`login_failed`, `max_price_exceeded`, …), when it gave one. */
  errorCode?: string | null;
}

type Sb = SupabaseClient<Database>;

interface OrderErrorShape {
  message?: string;
  code?: string;
}

export async function loadOrderExecutions(
  sb: Sb,
  organizationId: string,
  recommendationIds: string[],
): Promise<Map<string, OrderExecution>> {
  const out = new Map<string, OrderExecution>();
  if (recommendationIds.length === 0) return out;

  const { data, error } = await sb
    .from('retailer_order_lines')
    .select(
      `recommendation_id, tracking_number, carrier, estimated_delivery,
       retailer_orders!inner(organization_id, provider_order_id, status, retailer, error, placed_at)`,
    )
    .eq('retailer_orders.organization_id', organizationId)
    .in('recommendation_id', recommendationIds);

  if (error) throw error;

  // A rec could in principle have more than one line (a retry after a failure);
  // keep the most recently placed order so the tab reflects the live attempt.
  const latestPlacedAt = new Map<string, string>();

  for (const row of data ?? []) {
    const recId = row.recommendation_id;
    if (!recId) continue;
    const order = row.retailer_orders as unknown as {
      provider_order_id: string | null;
      status: RetailerOrderStatus;
      retailer: string;
      error: OrderErrorShape | null;
      placed_at: string;
    };

    const prev = latestPlacedAt.get(recId);
    if (prev && prev >= order.placed_at) continue;
    latestPlacedAt.set(recId, order.placed_at);

    out.set(recId, {
      providerOrderId: order.provider_order_id,
      status: order.status,
      retailer: order.retailer,
      trackingNumber: row.tracking_number,
      carrier: row.carrier,
      estimatedDelivery: row.estimated_delivery,
      errorMessage: order.error?.message ?? null,
      errorCode: order.error?.code ?? null,
    });
  }

  return out;
}
