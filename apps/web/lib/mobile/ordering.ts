import type {
  MobileOrderingContext,
  MobilePlacedOrder,
  MobileRetailerOrder,
  MobileRetailerOrderStatus,
  MobileRetailerOrders,
} from '@procuremate/shared-types';
import type { Json } from '@procuremate/shared-types/database.types';
import type { RetailerConnection } from '@/lib/ordering/connections-load';
import type { PlaceOrderOutcome } from '@/lib/ordering/place-order';
import { isOrderableRetailer, retailerLabel } from '@/lib/ordering/retailer';
import type { ShipToOption } from '@/lib/ordering/ship-to-load';
import { hasDefinitiveOrderError, mapProviderStatus } from '@/lib/ordering/status';

/**
 * The phone's checkout in ProcureMate's words (PM-537). Pure: the building
 * addresses, store connections and retailer orders the web cart already reads
 * come in; the payloads the phone parses come out.
 */

/**
 * What checkout needs before anything is sent: where it can deliver and which
 * stores it can order from. A building is listed even without a full address,
 * so the phone can say which one needs finishing on the web.
 */
export function buildMobileOrderingContext(input: {
  shipTo: readonly ShipToOption[];
  connections: readonly RetailerConnection[];
  testMode: boolean;
}): MobileOrderingContext {
  return {
    open: true,
    testMode: input.testMode,
    buildings: input.shipTo.map((option) => ({
      locationId: option.locationId,
      name: option.name,
      // The web cart's own one-line preview of the address.
      address: option.shipTo
        ? `${option.shipTo.line1}, ${option.shipTo.city} ${option.shipTo.state}`
        : null,
    })),
    stores: input.connections
      .filter((connection) => connection.status === 'active')
      .map((connection) => ({
        retailer: connection.retailer,
        label: retailerLabel(connection.retailer),
      })),
  };
}

/** A `retailer_orders` row the store never confirmed, with its lines. */
export interface UnconfirmedOrderRow {
  id: string;
  retailer: string;
  status: MobileRetailerOrderStatus;
  placed_at: string;
  max_price_cents: number;
  /** What `markOrderFailed` stored: the message, and the store's code when it refused. */
  error: Json | null;
  retailer_order_lines: {
    line_position: number;
    quantity: number;
    pack_size: number;
    inventory_items: { display_name: string } | null;
  }[];
}

/**
 * How long a request can still be placing an order. Every caller of the
 * placement seam runs inside one request — the web and phone checkouts allow
 * 60 s, Argus's confirm 300 s — so an order still pending after this will never
 * get its answer. The same wait the order-sync cron gives webhooks.
 */
const PLACING_WINDOW_MS = 10 * 60_000;

/**
 * The store refused the order outright: `markOrderFailed` keeps a rejection's
 * code, and only a rejection has one. "Already exists but could not be
 * retrieved" is the exception — an order may exist behind it.
 */
function storeRefused(row: UnconfirmedOrderRow): boolean {
  return row.status === 'failed' && hasDefinitiveOrderError(row.error);
}

function orderState(row: UnconfirmedOrderRow, now: string): MobileRetailerOrder['state'] {
  if (row.status === 'failed' || row.status === 'cancelled') return 'not_confirmed';
  const abandoned =
    (row.status === 'pending' || row.status === 'placing') &&
    Date.parse(now) - Date.parse(row.placed_at) > PLACING_WINDOW_MS;
  return abandoned ? 'not_confirmed' : 'awaiting_confirmation';
}

/**
 * Orders sent to a store that never answered with an order number. The existing
 * Orders list only learns of an order once the store confirms it, so without
 * this an order whose response was lost would be invisible — and invite a
 * second one. An attempt that failed, was cancelled, or that no request can
 * still be placing reads "not confirmed", so the person checks with the store;
 * anything else may still go through. An order the store refused outright is
 * left out: checkout already said it was not placed.
 */
export function buildMobileRetailerOrders(
  rows: readonly UnconfirmedOrderRow[],
  /** The clock, as ISO. */
  now: string,
): MobileRetailerOrders {
  return {
    orders: rows
      .filter((row) => !storeRefused(row))
      .map((row) => ({
        id: row.id,
        storeLabel: isOrderableRetailer(row.retailer) ? retailerLabel(row.retailer) : row.retailer,
        state: orderState(row, now),
        requestedAt: row.placed_at,
        maxPriceCents: row.max_price_cents,
        lines: [...row.retailer_order_lines]
          .sort((a, b) => a.line_position - b.line_position)
          .map((line) => ({
            productName: line.inventory_items?.display_name ?? 'Item',
            packs: line.quantity,
            packSize: line.pack_size,
          })),
      })),
  };
}

/**
 * The placement seam's answer for the phone. A fresh placement reports the
 * store's own status word, so it is translated the way stored orders are; an
 * order already placed today comes back as stored.
 */
export function toMobilePlacedOrder(outcome: PlaceOrderOutcome): MobilePlacedOrder {
  return outcome.alreadyPlaced
    ? { status: outcome.status, alreadyPlaced: true }
    : { status: mapProviderStatus(outcome.status), alreadyPlaced: false };
}
