import { createHash } from 'node:crypto';
import { computeMaxPriceCents, toCents } from '@procuremate/shared-types';
import { detectRetailer } from './retailer';
import type { OrderLineRequest, OrderRequest, ShipTo } from './provider';

/**
 * Builds a provider-agnostic order request from reviewed cart lines.
 *
 * Every amount crossing a provider boundary is integer cents — a float sent as
 * a spend cap is a rounding bug that costs real money.
 */

export type BuildFailure =
  | 'no_lines'
  | 'mixed_retailers'
  | 'unsupported_retailer'
  | 'incomplete_ship_to'
  | 'invalid_quantity'
  | 'invalid_price';

export interface BuildOrderLineInput {
  recommendationId: string | null;
  inventoryItemId: string;
  productUrl: string;
  quantity: number;
  unitPriceDollars: number;
  packSize?: number;
  vendorId?: string;
}

interface BuildOrderInput {
  shipTo: ShipTo;
  lines: BuildOrderLineInput[];
  idempotencyKey: string;
  tolerance?: number;
}

interface IdempotencyKeyInput {
  organizationId: string;
  locationId: string;
  lines: readonly {
    inventoryItemId: string;
    quantity: number;
    productUrl: string;
    packSize?: number;
    vendorId?: string;
  }[];
  approvedTotalCents: number;
  /** A coarse time bucket (e.g. 'YYYY-MM-DD') so the SAME cart can be legitimately
   *  re-ordered on a later day, while a same-day retry still collapses to one order. */
  dayBucket: string;
}

/**
 * A deterministic idempotency key for a cart intent.
 *
 * Why deterministic and not random: a per-request random key defeats the whole
 * point — if a placement times out after the retailer already took it, the
 * user's retry mints a NEW key and charges a SECOND time. Keying off the cart
 * contents means a retry re-sends the same key, so the unique
 * (organization_id, idempotency_key) row constraint and the provider's own
 * dedup both recognise it as the same order.
 *
 * The dayBucket lets an identical cart be ordered again on a different day
 * (normal restock cadence) without permanently blocking on the first order.
 * Returns a 36-char hex string — Zinc's documented key ceiling.
 */
export function orderIdempotencyKey(input: IdempotencyKeyInput): string {
  const linePart = [...input.lines]
    .map(
      (l) =>
        `${l.inventoryItemId}:${l.quantity}:${l.productUrl}:${l.packSize ?? 1}:${l.vendorId ?? ''}`,
    )
    .sort()
    .join(',');
  const canonical = `${input.organizationId}|${input.locationId}|${input.approvedTotalCents}|${input.dayBucket}|${linePart}`;
  return createHash('sha256').update(canonical).digest('hex').slice(0, 36);
}

/** A new purchase after a confirmed failure; every retry follows the same chain. */
export function retryOrderIdempotencyKey(previousKey: string, failedOrderId: string): string {
  return createHash('sha256')
    .update(`${previousKey}|retry|${failedOrderId}`)
    .digest('hex')
    .slice(0, 36);
}

function shipToComplete(s: ShipTo): boolean {
  // line2 is genuinely optional; everything else is required by both providers.
  return Boolean(
    s.name.trim() &&
    s.line1.trim() &&
    s.city.trim() &&
    s.state.trim() &&
    s.postalCode.trim() &&
    s.phone.trim(),
  );
}

export function buildOrderRequest(
  input: BuildOrderInput,
): { ok: true; request: OrderRequest } | { ok: false; reason: BuildFailure } {
  if (input.lines.length === 0) return { ok: false, reason: 'no_lines' };
  if (!shipToComplete(input.shipTo)) return { ok: false, reason: 'incomplete_ship_to' };

  const resolved: OrderLineRequest[] = [];
  let retailer: OrderRequest['retailer'] | null = null;

  for (const line of input.lines) {
    if (
      !Number.isInteger(line.quantity) ||
      line.quantity <= 0 ||
      !Number.isInteger(line.packSize ?? 1) ||
      (line.packSize ?? 1) <= 0
    ) {
      return { ok: false, reason: 'invalid_quantity' };
    }
    if (!Number.isFinite(line.unitPriceDollars) || line.unitPriceDollars < 0) {
      return { ok: false, reason: 'invalid_price' };
    }

    const product = detectRetailer(line.productUrl);
    if (!product) return { ok: false, reason: 'unsupported_retailer' };

    // One provider order goes to one retailer; the caller splits a mixed cart.
    if (retailer === null) retailer = product.retailer;
    else if (retailer !== product.retailer) return { ok: false, reason: 'mixed_retailers' };

    resolved.push({
      recommendationId: line.recommendationId,
      inventoryItemId: line.inventoryItemId,
      productUrl: product.url,
      retailerProductId: product.productId,
      quantity: line.quantity,
      unitPriceCents: toCents(line.unitPriceDollars),
      packSize: line.packSize ?? 1,
      vendorId: line.vendorId,
    });
  }

  if (retailer === null) return { ok: false, reason: 'no_lines' };

  return {
    ok: true,
    request: {
      retailer,
      shipTo: input.shipTo,
      lines: resolved,
      maxPriceCents: computeMaxPriceCents(resolved, input.tolerance),
      idempotencyKey: input.idempotencyKey,
    },
  };
}
