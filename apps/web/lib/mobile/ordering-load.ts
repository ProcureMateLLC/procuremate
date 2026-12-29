import type { MobileOrderingContext, MobileRetailerOrders } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isZincTestMode, orderingEnabled } from '@/lib/ordering/config';
import { loadConnections } from '@/lib/ordering/connections-load';
import { loadShipToOptions } from '@/lib/ordering/ship-to-load';
import { buildMobileOrderingContext, buildMobileRetailerOrders } from './ordering';

type Sb = SupabaseClient<Database>;

/** How far back an unconfirmed order stays on the phone. */
const UNCONFIRMED_WINDOW_DAYS = 30;
const UNCONFIRMED_LIMIT = 20;
const DAY_MS = 86_400_000;

/**
 * Checkout's context. With ordering unconfigured nothing is read — the same rule
 * as the web Buy page. Both keep saved cart items visible without offering checkout.
 */
export async function loadMobileOrderingContext(
  sb: Sb,
  organizationId: string,
): Promise<MobileOrderingContext> {
  if (!orderingEnabled()) return { open: false, testMode: false, buildings: [], stores: [] };
  const [shipTo, connections] = await Promise.all([
    loadShipToOptions(sb, organizationId),
    loadConnections(sb, organizationId),
  ]);
  return buildMobileOrderingContext({ shipTo, connections, testMode: isZincTestMode() });
}

/**
 * Orders sent to a store that never confirmed them (no store order number), so
 * an order whose answer was lost stays visible instead of inviting a second one.
 */
export async function loadMobileRetailerOrders(
  sb: Sb,
  organizationId: string,
  now: Date,
): Promise<MobileRetailerOrders> {
  const since = new Date(now.getTime() - UNCONFIRMED_WINDOW_DAYS * DAY_MS).toISOString();
  const { data, error } = await sb
    .from('retailer_orders')
    .select(
      'id, retailer, status, placed_at, max_price_cents, error, retailer_order_lines(line_position, quantity, pack_size, inventory_items(display_name))',
    )
    .eq('organization_id', organizationId)
    .is('provider_order_id', null)
    .gte('placed_at', since)
    .order('placed_at', { ascending: false })
    .limit(UNCONFIRMED_LIMIT);
  if (error) throw new Error(error.message);
  return buildMobileRetailerOrders(data ?? [], now.toISOString());
}
