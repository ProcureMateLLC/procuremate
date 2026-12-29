import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database } from '@procuremate/shared-types/database.types';
import { computeMaxPriceCents } from '@procuremate/shared-types';
import { MAX_PACKS_PER_LINE } from '@/lib/buy/checkout-model';
import {
  buildOrderRequest,
  orderIdempotencyKey,
  retryOrderIdempotencyKey,
  type BuildFailure,
  type BuildOrderLineInput,
} from './order-request';
import { activeConnectionFor } from './connections-load';
import { retailerLabel } from './retailer';
import { loadShipToOptions } from './ship-to-load';
import {
  ensureOrder,
  ensureRetailerVendor,
  hasUnconfirmedOrders,
  loadItemsAlreadyOnTheWay,
  loadOrderAttempt,
  markOrderFailed,
  markOrderPlaced,
} from './orders-load';
import { providerForRetailer } from './providers';
import { zincApiKey } from './config';
import { canRetryOrder, mapProviderStatus, type RetailerOrderStatus } from './status';
import { ProviderAuthError, ProviderNotConfiguredError, ProviderRejectedError } from './provider';
import type { PlacementResult, ProviderOrderStatus } from './provider';
import { logger } from '@/lib/logger';

/**
 * The ONE placement seam. The cart's checkout route (POST /api/ordering/orders),
 * the phone's (POST /api/mobile/ordering/orders) and Argus's `place-order` action
 * call this after their own gates, so an order placed from a chat card or the
 * phone follows exactly the steps a cart order does:
 * ship-to lookup, the deterministic idempotency key, the request build, the
 * connection lookup, `retailer_order_prepare`, the provider call, and the
 * placed-but-post-write-failed rule. Nothing here re-implements a step the
 * route used to own; the route's body moved here.
 *
 * Every refusal throws `OrderRefusal` with the HTTP status and code the routes
 * answer: those made before anything is sent, the store turning the order down,
 * and our credentials refused — each a send that bought nothing, so a caller can
 * say so. Anything thrown after the provider accepted is never a refusal — see
 * the catch below.
 */

type Sb = SupabaseClient<Database>;

interface PlaceOrderInput {
  organizationId: string;
  locationId: string;
  lines: BuildOrderLineInput[];
  /** The total the user actually saw and approved, in integer cents. */
  approvedTotalCents: number;
}

export type PlaceOrderOutcome =
  | {
      alreadyPlaced: false;
      orderId: string;
      providerOrderId: string;
      status: ProviderOrderStatus;
    }
  | {
      /** This exact cart was already placed today; nothing new was charged. */
      alreadyPlaced: true;
      orderId: string;
      providerOrderId: string | null;
      status: RetailerOrderStatus;
    };

/**
 * The body of a checkout: one store's lines, a delivery building, and the total
 * the person approved. One schema for every door into the seam — the web cart's
 * route and the phone's — so neither can accept an order the other would refuse.
 */
export const placeOrderBodySchema = z.object({
  locationId: z.string().uuid(),
  lines: z
    .array(
      z.object({
        recommendationId: z.string().uuid().nullable(),
        inventoryItemId: z.string().uuid(),
        productUrl: z.string().url(),
        quantity: z.number().int().positive().max(MAX_PACKS_PER_LINE),
        vendorId: z.string().uuid().optional(),
        packSize: z.number().int().positive().max(10000).default(1),
        unitPriceDollars: z.number().nonnegative(),
      }),
    )
    .min(1)
    .max(50),
  /** The total the user actually saw and approved, in cents. */
  approvedTotalCents: z.number().int().positive(),
});

/** A refusal: this send bought nothing — refused before it went, or by the store. */
export class OrderRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OrderRefusal';
  }
}

const FAILURE_COPY: Record<BuildFailure, string> = {
  no_lines: 'Your cart is empty.',
  mixed_retailers: 'These items come from different stores — order one store at a time.',
  unsupported_retailer: 'We can’t order from that store yet.',
  incomplete_ship_to: 'Add a full delivery address for this building before ordering.',
  invalid_quantity: 'One of the quantities is invalid.',
  invalid_price: 'One of the prices is invalid.',
};

/**
 * `retailer_order_prepare` refuses with an `invalid:` sentence. The two the
 * user can act on get their own code; the rest mean the cart no longer matches
 * what the store sells.
 */
function prepareRefusal(err: unknown): unknown {
  const message =
    typeof err === 'object' && err !== null && 'message' in err && typeof err.message === 'string'
      ? err.message
      : '';
  if (message === 'invalid: vendor requires verification') {
    return new OrderRefusal(
      409,
      'vendor_unverified',
      'This seller needs to be verified before ordering.',
    );
  }
  if (message.startsWith('invalid:')) {
    // Shown as-is by the web cart and the phone, so it says what to do on either.
    return new OrderRefusal(
      409,
      'cart_changed',
      'Something in this order changed since it was added — an item or its store may have been removed. Remove it from the order and choose a store again. Nothing was sent.',
    );
  }
  return err;
}

/**
 * What the store answered. A replay ("already exists") IS the order an earlier,
 * unanswered send created — possibly one the store has since failed — so it is
 * that order, in ProcureMate's words, never a new purchase.
 */
function placedOutcome(orderId: string, placement: PlacementResult): PlaceOrderOutcome {
  const { providerOrderId, status } = placement;
  return placement.alreadyExists
    ? { alreadyPlaced: true, orderId, providerOrderId, status: mapProviderStatus(status) }
    : { alreadyPlaced: false, orderId, providerOrderId, status };
}

/** Nothing is sent for an item already on the way; the refusal names each one. */
function alreadyOnTheWay(names: readonly string[]): OrderRefusal {
  const one = names.length === 1;
  const items = new Intl.ListFormat('en', { type: 'conjunction' }).format(names);
  return new OrderRefusal(
    409,
    'already_on_the_way',
    `${items} ${one ? 'is' : 'are'} already on the way, so nothing was sent. Order more once ${one ? "it's" : "they're"} checked in.`,
  );
}

export async function placeRestockOrder(
  sb: Sb,
  service: Sb,
  input: PlaceOrderInput,
): Promise<PlaceOrderOutcome> {
  const { organizationId, locationId, lines, approvedTotalCents } = input;

  const shipToOption = (await loadShipToOptions(sb, organizationId)).find(
    (o) => o.locationId === locationId,
  );
  if (!shipToOption?.shipTo) {
    throw new OrderRefusal(422, 'incomplete_ship_to', FAILURE_COPY.incomplete_ship_to);
  }

  // Deterministic: a retry of the same cart re-sends the SAME key, so the
  // provider dedups instead of placing (and charging) a second order. The day
  // bucket lets the same cart be legitimately re-ordered on a later day.
  const idempotencyKey = orderIdempotencyKey({
    organizationId,
    locationId,
    lines,
    approvedTotalCents,
    dayBucket: new Date().toISOString().slice(0, 10),
  });
  const built = buildOrderRequest({ shipTo: shipToOption.shipTo, lines, idempotencyKey });
  if (!built.ok) throw new OrderRefusal(422, built.reason, FAILURE_COPY[built.reason]);
  let request = built.request;

  // The user must not approve one total and have us spend a higher one.
  if (computeMaxPriceCents(request.lines, 0) !== approvedTotalCents) {
    throw new OrderRefusal(409, 'price_changed', 'Prices changed — review the cart and try again.');
  }

  // Walk confirmed failures before checking stock on the way. The final key
  // identifies a retry's own live order; a failed ancestor cannot exempt it.
  for (let attempt = 0; ; attempt++) {
    const prior = await loadOrderAttempt(sb, organizationId, request.idempotencyKey);
    if (!prior || !canRetryOrder(prior)) break;
    if (attempt >= 20) {
      throw new OrderRefusal(
        409,
        'retry_limit',
        'This order has failed repeatedly. Check the reason under Orders before trying again.',
      );
    }
    request = {
      ...request,
      idempotencyKey: retryOrderIdempotencyKey(request.idempotencyKey, prior.id),
    };
  }

  if (
    await hasUnconfirmedOrders(
      sb,
      organizationId,
      request.lines.map((line) => line.inventoryItemId),
    )
  ) {
    throw new OrderRefusal(
      409,
      'order_unconfirmed',
      'An earlier order for these items is still awaiting confirmation. Nothing new was sent. Check Orders in a few minutes before ordering again.',
    );
  }

  // The Buy board never offers to order again what is already on the way; the
  // phone's cart and Argus reach this seam without it, so the rule lives here.
  const onTheWay = await loadItemsAlreadyOnTheWay(sb, organizationId, {
    itemIds: request.lines.map((line) => line.inventoryItemId),
    idempotencyKey: request.idempotencyKey,
  });
  if (onTheWay.length > 0) throw alreadyOnTheWay(onTheWay);

  const connection = await activeConnectionFor(service, organizationId, request.retailer);
  if (!connection) {
    // The display name, not the key: this string is read by a user who calls
    // the store "The Home Depot", not "homedepot".
    throw new OrderRefusal(
      409,
      'not_connected',
      `Connect your ${retailerLabel(request.retailer)} account before ordering.`,
    );
  }

  if (request.lines.some((line) => !line.vendorId && !line.recommendationId)) {
    const vendor = await ensureRetailerVendor(sb, organizationId, request.retailer);
    for (const line of request.lines) {
      if (!line.vendorId && !line.recommendationId) line.vendorId = vendor.id;
    }
  }

  // Find-or-create the order row BEFORE the outbound call. If this exact cart
  // was already placed, short-circuit and return it — never charge twice.
  let ensured: Awaited<ReturnType<typeof ensureOrder>>;
  try {
    ensured = await ensureOrder(sb, { request, connection });
  } catch (err) {
    throw prepareRefusal(err);
  }
  const orderId = ensured.orderId;
  if (ensured.existingPlacement) {
    return {
      alreadyPlaced: true,
      orderId,
      providerOrderId: ensured.existingPlacement.providerOrderId,
      status: ensured.existingPlacement.status,
    };
  }

  // Tracks whether the provider call actually SUCCEEDED. If it did but a later
  // DB write throws, we must NOT mark the order failed (that orphans a paid
  // order and invites a double-charge retry).
  let placement: PlacementResult | null = null;
  try {
    const provider = providerForRetailer(request.retailer);
    placement = await provider.placeOrder(request, {
      apiKey: zincApiKey(),
      externalRef: connection.externalRef,
    });

    // The order update and its purchase lifecycle changes commit together through
    // retailer_order_sync_purchase; there is no separate recommendation write.
    await markOrderPlaced(service, orderId, placement, mapProviderStatus(placement.status));

    logger.info('ordering: order placed', {
      subsystem: 'web:ordering',
      organization_id: organizationId,
      retailer: request.retailer,
      provider_order_id: placement.providerOrderId,
      already_exists: placement.alreadyExists,
    });

    return placedOutcome(orderId, placement);
  } catch (err) {
    if (placement) {
      // The provider ACCEPTED the order but a post-placement DB write failed.
      // The money moved — never mark this failed. Best-effort record the id so
      // the webhook/cron can still reconcile it, and report success so the
      // caller does not invite a double-charge retry.
      const accepted = placement;
      await markOrderPlaced(service, orderId, accepted, mapProviderStatus(accepted.status)).catch(
        (writeErr: unknown) => {
          logger.error('ordering: placed but post-write failed — order needs reconcile', {
            subsystem: 'web:ordering',
            organization_id: organizationId,
            order_id: orderId,
            provider_order_id: accepted.providerOrderId,
            error: writeErr instanceof Error ? writeErr.message : String(writeErr),
          });
        },
      );
      return placedOutcome(orderId, accepted);
    }
    // Keep the failed attempt for reconciliation. Unknown outcomes remain
    // blocked; a definite refusal can start a new, deterministic attempt.
    await markOrderFailed(service, orderId, err);
    // The store refused our credentials, or ordering has none: this send never
    // reached it, so every caller can say nothing was sent. Someone has to fix it.
    if (err instanceof ProviderAuthError || err instanceof ProviderNotConfiguredError) {
      logger.error('ordering: the store refused our credentials', {
        subsystem: 'web:ordering',
        organization_id: organizationId,
        error: err.message,
      });
      throw new OrderRefusal(
        503,
        'not_configured',
        "Ordering isn't available right now. Nothing was sent.",
      );
    }
    // The store refused the order itself (out of stock, a bad address): nothing
    // was ordered, and its reason is what the person needs. "Already exists but
    // could not be retrieved" may hide an order, so that one stays unconfirmed.
    if (err instanceof ProviderRejectedError && err.code !== 'already_exists_unresolvable') {
      throw new OrderRefusal(
        409,
        'provider_rejected',
        `${retailerLabel(request.retailer)} did not accept this order: ${err.message}`,
      );
    }
    throw err;
  }
}
