import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { OrderRequest, PlacementResult, ProviderOrderState } from './provider';
import { ProviderRejectedError } from './provider';
import type { RetailerConnection } from './connections-load';
import type { RetailerOrderStatus } from './status';
import { logger } from '@/lib/logger';
import { retailerHost, retailerLabel, retailerVendorTier, type RetailerKey } from './retailer';
import {
  buildOpenOrders,
  type IncomingRecommendation,
  type IncomingOrderLine,
  type OpenOrder,
} from './open-orders';
export type { OpenOrder } from './open-orders';

type Sb = SupabaseClient<Database>;

// Applied in Postgres before paging/limiting: a failed lookup must never vanish
// behind an older page of definite refusals and permit a duplicate purchase.
const UNCONFIRMED_FILTER =
  'status.in.(pending,placing),and(status.eq.failed,provider_order_id.is.null,or(error->>code.is.null,error->>code.eq.already_exists_unresolvable))';

export async function loadOrderAttempt(sb: Sb, organizationId: string, key: string) {
  const { data, error } = await sb
    .from('retailer_orders')
    .select('id, status, provider_order_id, error')
    .eq('organization_id', organizationId)
    .eq('idempotency_key', key)
    .maybeSingle();
  if (error) throw error;
  return data
    ? {
        id: data.id,
        status: data.status,
        providerOrderId: data.provider_order_id,
        error: data.error,
      }
    : null;
}

/** Unanswered sends block every cart key, including after the UTC day changes. */
export async function hasUnconfirmedOrders(
  sb: Sb,
  organizationId: string,
  itemIds: readonly string[],
): Promise<boolean> {
  const { data, error } = await sb
    .from('retailer_orders')
    .select('id, retailer_order_lines!inner(inventory_item_id)')
    .eq('organization_id', organizationId)
    .eq('provider', 'zinc')
    .is('provider_order_id', null)
    .or(UNCONFIRMED_FILTER)
    .in('retailer_order_lines.inventory_item_id', [...new Set(itemIds)])
    .limit(1);
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

/**
 * The seller a purchase on the ordering rail is recorded against: the store
 * itself, under its name ("Walmart") or its domain ("walmart.com").
 *
 * Price research creates rows under the same names, and the vendor classifier
 * flags every marketplace for verification (tier 3), so most workspaces'
 * "Amazon" row refuses an order. That flag is about a seller found on the web;
 * a rail order goes to the store through the account the person connected. So a
 * flagged row is never inherited: the first unflagged row under either name is
 * used, else one is created under the first name still free. Only when both
 * names are taken by flagged rows is the flagged one returned, and checkout then
 * offers "Mark seller verified". No row's own decision is ever changed here.
 */
export async function ensureRetailerVendor(
  sb: Sb,
  organizationId: string,
  retailer: RetailerKey,
): Promise<{ id: string; name: string }> {
  const names = [retailerLabel(retailer), retailerHost(retailer)];
  // The savings sweep classifies every vendor with no tier and flags each
  // marketplace, so the store's row always carries its tier: set on create,
  // and filled in on an untiered row this adopts (never changing a set one).
  const tier = retailerVendorTier(retailer);
  const { data: rows, error } = await sb
    .from('vendors')
    .select('id, name, verify_before_ordering, tier')
    .eq('organization_id', organizationId)
    .in('name', names);
  if (error) throw error;
  const byName = new Map((rows ?? []).map((row) => [row.name, row]));

  for (const name of names) {
    const row = byName.get(name);
    if (row && !row.verify_before_ordering) {
      if (row.tier === null) {
        const { error: tierError } = await sb
          .from('vendors')
          .update({ tier })
          .eq('id', row.id)
          .is('tier', null);
        if (tierError) throw tierError;
      }
      return { id: row.id, name: row.name };
    }
  }
  const free = names.find((name) => !byName.has(name));
  if (free === undefined) {
    const flagged = byName.get(names[0]!)!;
    return { id: flagged.id, name: flagged.name };
  }

  const { error: createError } = await sb.from('vendors').upsert(
    {
      organization_id: organizationId,
      name: free,
      website: `https://${retailerHost(retailer)}`,
      tier,
    },
    { onConflict: 'organization_id,name', ignoreDuplicates: true },
  );
  if (createError) throw createError;
  // A concurrent create can win the name; whatever row holds it now is the one,
  // with its own verification decision untouched.
  const { data, error: readError } = await sb
    .from('vendors')
    .select('id, name')
    .eq('organization_id', organizationId)
    .eq('name', free)
    .single();
  if (readError) throw readError;
  return { id: data.id, name: data.name };
}

interface CreatePendingOrderArgs {
  request: OrderRequest;
  connection: RetailerConnection;
}

interface EnsureOrderResult {
  orderId: string;
  existingPlacement: { providerOrderId: string | null; status: RetailerOrderStatus } | null;
}

/** Authenticated RPC: validates tenant ownership and saves header + lines atomically. */
export async function ensureOrder(
  sb: Sb,
  args: CreatePendingOrderArgs,
): Promise<EnsureOrderResult> {
  const { request, connection } = args;
  const { data, error } = await sb.rpc('retailer_order_prepare', {
    p_connection: connection.id,
    p_key: request.idempotencyKey,
    p_ship_to: { ...request.shipTo },
    p_max_price: request.maxPriceCents,
    p_lines: request.lines.map((line) => ({ ...line })),
  });
  if (error) throw error;
  const order = data?.[0];
  if (!order) throw new Error('Order was not saved');
  return {
    orderId: order.id,
    existingPlacement: isSubmittedOrder(order)
      ? { providerOrderId: order.provider_order_id, status: order.status }
      : null,
  };
}

/**
 * The store has this order, or it is being sent: `ensureOrder` never sends it
 * again. A provider id is proof of acceptance even while Zinc still calls it
 * pending.
 */
function isSubmittedOrder(order: {
  status: RetailerOrderStatus;
  provider_order_id: string | null;
}): boolean {
  return (
    order.provider_order_id !== null || ['placing', 'placed', 'cancelled'].includes(order.status)
  );
}

/**
 * The items in this order already on the way, by name in the order's own
 * order — the Buy board's rule, from the same open orders. None when this exact
 * order (same key) already reached the store: that is the retry of the order
 * that put them on the way, and `ensureOrder` answers it "already placed". An
 * attempt stored under the key that the store never received does not count —
 * the stock on the way came from another order, and this one would be sent.
 */
export async function loadItemsAlreadyOnTheWay(
  sb: Sb,
  organizationId: string,
  order: { itemIds: readonly string[]; idempotencyKey: string },
): Promise<string[]> {
  const open = new Set((await loadOpenOrders(sb, organizationId)).map((o) => o.inventoryItemId));
  const onTheWay = [...new Set(order.itemIds)].filter((id) => open.has(id));
  if (onTheWay.length === 0) return [];

  const { data: stored, error } = await sb
    .from('retailer_orders')
    .select('status, provider_order_id')
    .eq('organization_id', organizationId)
    .eq('idempotency_key', order.idempotencyKey)
    .maybeSingle();
  if (error) throw error;
  if (
    stored &&
    stored.status !== 'failed' &&
    stored.status !== 'cancelled' &&
    isSubmittedOrder(stored)
  )
    return [];

  const { data: items, error: itemsError } = await sb
    .from('inventory_items')
    .select('id, display_name')
    .eq('organization_id', organizationId)
    .in('id', onTheWay);
  if (itemsError) throw itemsError;
  const names = new Map((items ?? []).map((item) => [item.id, item.display_name]));
  return onTheWay.map((id) => names.get(id) ?? 'An item');
}

/** Records a successful placement: the provider order id and mapped status. */
export async function markOrderPlaced(
  sb: Sb,
  orderId: string,
  result: PlacementResult,
  status: RetailerOrderStatus,
): Promise<void> {
  const { error } = await sb
    .from('retailer_orders')
    .update({
      provider_order_id: result.providerOrderId,
      status,
      error: null,
    })
    .eq('id', orderId);
  if (error) throw error;
}

/**
 * Records a failed placement. Stores the structured error (including the
 * provider's rejection code when present) and flips the order to `failed`; the
 * caller separately leaves every recommendation in `accepted` so the user can
 * retry. Best-effort: never throws, so a failure here cannot mask the original
 * placement error the route is already handling — but a failure to persist IS
 * logged, so it doesn't leave a silently-stuck `pending` row with no trace.
 */
export async function markOrderFailed(sb: Sb, orderId: string, err: unknown): Promise<void> {
  const detail: { message: string; name?: string; code?: string } =
    err instanceof Error ? { message: err.message, name: err.name } : { message: String(err) };
  // Preserve the provider's rejection code — the most actionable field, dropped
  // if we only kept message/name. Only the store's own refusal proves no order
  // exists under the key: refused credentials say nothing about an earlier send.
  if (err instanceof ProviderRejectedError) detail.code = err.code;

  const { error } = await sb
    .from('retailer_orders')
    .update({ status: 'failed', error: detail })
    .eq('id', orderId)
    .is('provider_order_id', null);
  if (error) {
    logger.error('ordering: markOrderFailed could not persist failed state', {
      subsystem: 'web:ordering',
      order_id: orderId,
      error: error.message,
    });
  }
}

/**
 * Reconciles a stored order against fresh provider state (used by the webhook
 * and the poll cron). Writes totals and per-line tracking; does NOT advance any
 * recommendation — that is the caller's decision, keyed off the specific event.
 */
export async function applyProviderState(
  sb: Sb,
  orderId: string,
  status: RetailerOrderStatus,
  state: ProviderOrderState,
): Promise<void> {
  const patch: Database['public']['Tables']['retailer_orders']['Update'] = { status };
  if (state.totals) {
    patch.subtotal_cents = state.totals.subtotalCents;
    patch.tax_cents = state.totals.taxCents;
    patch.shipping_cents = state.totals.shippingCents;
    patch.total_cents = state.totals.totalCents;
  }
  if (state.error) patch.error = { code: state.error.code, message: state.error.message };

  const { error } = await sb.from('retailer_orders').update(patch).eq('id', orderId);
  if (error) throw error;

  // Persist the submitted order so each product gets its own tracking details.
  const { data: lines, error: linesError } = await sb
    .from('retailer_order_lines')
    .select('id')
    .eq('retailer_order_id', orderId)
    .order('line_position', { ascending: true })
    .order('id', { ascending: true });
  if (linesError) throw linesError;

  for (const t of state.tracking) {
    const line = lines?.[t.lineIndex];
    if (!line) continue;
    const { error: trackingError } = await sb
      .from('retailer_order_lines')
      .update({
        tracking_number: t.trackingNumber,
        carrier: t.carrier,
        tracking_status: t.status,
        estimated_delivery: t.estimatedDelivery,
      })
      .eq('id', line.id);
    if (trackingError) throw trackingError;
  }
}

interface OrderLineRef {
  recommendationId: string | null;
  inventoryItemId: string;
}

/** The order behind a provider order id, with its recommendation links. */
interface StoredOrder {
  id: string;
  organizationId: string;
  status: RetailerOrderStatus;
  providerOrderId: string | null;
  lines: OrderLineRef[];
}

interface StaleOrder extends StoredOrder {
  idempotencyKey: string;
  updatedAt: string;
  existenceConfirmed: boolean;
}

/** A complete lookup after the grace window confirmed that nothing reached Zinc. */
export async function markOrderNotPlaced(sb: Sb, order: StaleOrder): Promise<boolean> {
  const { data, error } = await sb
    .from('retailer_orders')
    .update({
      status: 'failed',
      error: {
        code: 'not_placed',
        message: 'The store did not receive this order. You can try again.',
      },
    })
    .eq('id', order.id)
    .eq('updated_at', order.updatedAt)
    .is('provider_order_id', null)
    .select('id');
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

export async function findOrderByProviderId(
  sb: Sb,
  providerOrderId: string,
): Promise<StoredOrder | null> {
  const { data, error } = await sb
    .from('retailer_orders')
    .select(
      'id, organization_id, status, provider_order_id, retailer_order_lines(recommendation_id, inventory_item_id)',
    )
    .eq('provider_order_id', providerOrderId)
    .eq('provider', 'zinc')
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  return {
    id: data.id,
    organizationId: data.organization_id,
    status: data.status,
    providerOrderId: data.provider_order_id,
    lines: (data.retailer_order_lines ?? []).map((l) => ({
      recommendationId: l.recommendation_id,
      inventoryItemId: l.inventory_item_id,
    })),
  };
}

/**
 * Orders that currently have stock on the way — a recommendation in `purchased`
 * or `awaiting_receipt`. The Shop board uses this to show "on the way" instead
 * of a buy CTA so a user can't re-order something already ordered, and the
 * reorder-by date counts the units they bring.
 *
 * Keyed off the RECOMMENDATION lifecycle rather than the retailer order status
 * on purpose: an order row stays `placed` forever (there is no terminal
 * "received" order state), but the recommendation clears to `received`/
 * `reconciled` on check-in, so this naturally stops flagging an item once it
 * actually arrives. It also covers the manual "Mark purchased" path, not just
 * Zinc-placed orders.
 */
export async function loadOpenOrders(
  sb: Sb,
  organizationId: string,
  options: { includeArrivals?: boolean } = {},
): Promise<OpenOrder[]> {
  const recommendations: IncomingRecommendation[] = [];
  let cursor: string | null = null;
  for (;;) {
    let query = sb
      .from('recommendations')
      .select(
        'id, inventory_item_id, status, expected_qty, received_qty, received_at, cancelled_at',
      )
      .eq('organization_id', organizationId)
      .in('status', ['purchased', 'awaiting_receipt'])
      .order('id', { ascending: true })
      .limit(500);
    if (cursor) query = query.gt('id', cursor);
    const { data, error } = await query;
    if (error) throw error;
    recommendations.push(...(data ?? []));
    if (!data || data.length < 500) break;
    const next = data.at(-1)!.id;
    if (next === cursor) throw new Error('Incoming recommendation pagination did not advance');
    cursor = next;
  }
  // Existing checkout guards deliberately retain the recommendation's open intent,
  // including unknown provider outcomes. Forecast qualification cannot relax them.
  if (!options.includeArrivals)
    return recommendations.map((r) => ({
      inventoryItemId: r.inventory_item_id,
      expectedQty: r.expected_qty,
    }));
  const lines: IncomingOrderLine[] = [];
  for (let start = 0; start < recommendations.length; start += 100) {
    cursor = null;
    for (;;) {
      let query = sb
        .from('retailer_order_lines')
        .select(
          'id, retailer_order_id, recommendation_id, inventory_item_id, quantity, pack_size, estimated_delivery, retailer_orders!inner(organization_id, status)',
        )
        .eq('retailer_orders.organization_id', organizationId)
        .in(
          'recommendation_id',
          recommendations.slice(start, start + 100).map((r) => r.id),
        )
        .order('id', { ascending: true })
        .limit(500);
      if (cursor) query = query.gt('id', cursor);
      const { data, error } = await query;
      if (error) throw error;
      for (const line of data ?? []) {
        if (line.retailer_orders.organization_id !== organizationId)
          throw new Error('Incoming order scope mismatch');
        lines.push({ ...line, orderStatus: line.retailer_orders.status });
      }
      if (!data || data.length < 500) break;
      const next = data.at(-1)!.id;
      if (next === cursor) throw new Error('Incoming line pagination did not advance');
      cursor = next;
    }
  }
  return buildOpenOrders(recommendations, lines);
}

/** Pending orders and unanswered sends whose last write is older than the grace window. */
export async function loadStaleOrders(
  sb: Sb,
  olderThanIso: string,
  limit: number,
): Promise<StaleOrder[]> {
  const { data, error } = await sb
    .from('retailer_orders')
    .select(
      'id, organization_id, status, provider_order_id, idempotency_key, updated_at, error, retailer_order_lines(recommendation_id, inventory_item_id)',
    )
    .or(UNCONFIRMED_FILTER)
    .eq('provider', 'zinc')
    .lt('updated_at', olderThanIso)
    .order('updated_at', { ascending: true })
    .limit(limit);

  if (error) throw error;

  return (data ?? []).map((d) => ({
    id: d.id,
    organizationId: d.organization_id,
    status: d.status,
    providerOrderId: d.provider_order_id,
    idempotencyKey: d.idempotency_key,
    updatedAt: d.updated_at,
    existenceConfirmed:
      typeof d.error === 'object' &&
      d.error !== null &&
      !Array.isArray(d.error) &&
      d.error.code === 'already_exists_unresolvable',
    lines: (d.retailer_order_lines ?? []).map((l) => ({
      recommendationId: l.recommendation_id,
      inventoryItemId: l.inventory_item_id,
    })),
  }));
}
