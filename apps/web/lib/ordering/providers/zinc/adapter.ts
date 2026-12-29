import { zincRequest } from './client';
import { ProviderRejectedError, ProviderTransientError } from '@/lib/ordering/provider';
import { SUPPORTED_RETAILERS } from '@/lib/ordering/retailer';
import type {
  OrderProvider,
  OrderRequest,
  PlacementResult,
  ProviderContext,
  ProviderOrderState,
  ProviderOrderStatus,
  ShipTo,
} from '@/lib/ordering/provider';

/**
 * Zinc places orders on the CUSTOMER'S OWN retailer account via a managed
 * account (`retailer_credentials_id`), so ProcureMate never touches the money
 * for goods and stores no retailer password.
 *
 * Zinc identifies products by URL and infers the retailer from it — which is
 * exactly the identifier this codebase already has (`recommendations.source_url`).
 */

interface ZincOrderResponse {
  id: string;
  status: ProviderOrderStatus;
  metadata?: Record<string, string> | null;
  /**
   * Null while the order is processing. On a failure `error` is a plain sentence
   * and the machine code sits beside it in `error_type` (or `error_details.code`)
   * — Zinc's documented shape, confirmed against the sandbox (PM-558).
   */
  job_result?: {
    error?: string | null;
    error_type?: string | null;
    error_details?: { code?: string | null } | null;
    price_components?: {
      subtotal?: number;
      tax?: number;
      shipping?: number;
      total?: number;
    } | null;
  } | null;
  tracking_numbers?:
    | {
        carrier?: string | null;
        tracking_number: string;
        status?: string | null;
        estimated_delivery_date?: string | null;
      }[]
    | null;
}

/** Key under which we stamp our idempotency key into Zinc's metadata. */
const METADATA_IDEMPOTENCY_KEY = 'pm_idempotency_key';

/**
 * Zinc requires first/last name separately; our ship-to is a single facility
 * name (a building, not a person). Send it whole as the first name with a
 * filler surname rather than guessing a split that would mangle "Nursing AB".
 */
function toZincAddress(s: ShipTo) {
  return {
    first_name: s.name,
    last_name: '.',
    address_line1: s.line1,
    address_line2: s.line2,
    city: s.city,
    state: s.state,
    postal_code: s.postalCode,
    phone_number: s.phone,
    country: 'US',
  };
}

function normalise(res: ZincOrderResponse): ProviderOrderState {
  // Zinc's price_components (subtotal/tax/shipping/total) are integer cents — the
  // same unit we send in `max_price` — so they map straight into our *Cents
  // fields. If Zinc ever returned dollars here, totals would be 100x off, so this
  // is the one provider-trusted money assumption in the adapter; keep it visible.
  const pc = res.job_result?.price_components ?? null;
  const reason = res.job_result?.error ?? null;
  const code = res.job_result?.error_type ?? res.job_result?.error_details?.code ?? null;

  return {
    status: res.status,
    totals: pc
      ? {
          subtotalCents: pc.subtotal ?? 0,
          taxCents: pc.tax ?? 0,
          shippingCents: pc.shipping ?? 0,
          totalCents: pc.total ?? 0,
        }
      : null,
    tracking: (res.tracking_numbers ?? []).map((t, lineIndex) => ({
      lineIndex,
      carrier: t.carrier ?? null,
      trackingNumber: t.tracking_number,
      status: t.status ?? null,
      estimatedDelivery: t.estimated_delivery_date ?? null,
    })),
    error: reason || code ? { code: code ?? 'unknown', message: reason ?? 'Order failed' } : null,
  };
}

/**
 * Recovers the order behind a duplicate idempotency key.
 *
 * Zinc's create response does not echo `idempotency_key`, so a replay cannot be
 * matched on it directly. We stamp it into `metadata` (a documented, caller-
 * controlled field) on the way out and match on that on the way back.
 */
async function findByIdempotencyKey(
  key: string,
  ctx: ProviderContext,
): Promise<ZincOrderResponse | null> {
  // Exact server-side metadata filtering avoids mistaking the first page of
  // recent orders for a complete search. Zinc keys are unique across the account.
  const query = new URLSearchParams({
    limit: '1',
    metadata_key: METADATA_IDEMPOTENCY_KEY,
    metadata_value: key,
  });
  const res = await zincRequest<{ orders?: ZincOrderResponse[]; total?: number }>(
    `/orders?${query.toString()}`,
    { method: 'GET', apiKey: ctx.apiKey },
  );
  const found = res.orders?.find((o) => o.metadata?.[METADATA_IDEMPOTENCY_KEY] === key);
  if (found?.id && found.status) return found;
  if (Array.isArray(res.orders) && res.orders.length === 0 && res.total === 0) return null;
  // A malformed, incomplete, or unfiltered answer proves nothing about absence.
  throw new ProviderTransientError('zinc', 'Zinc order lookup returned an incomplete answer');
}

function unresolvableReplay(): ProviderRejectedError {
  return new ProviderRejectedError(
    'zinc',
    'already_exists_unresolvable',
    'Zinc reported this order was already placed but it could not be retrieved. Check the Zinc dashboard before retrying.',
  );
}

export const zincAdapter: OrderProvider = {
  key: 'zinc',

  supports(retailer) {
    return SUPPORTED_RETAILERS.includes(retailer);
  },

  async placeOrder(req: OrderRequest, ctx: ProviderContext): Promise<PlacementResult> {
    const body = {
      products: req.lines.map((l) => ({ url: l.productUrl, quantity: l.quantity })),
      shipping_address: toZincAddress(req.shipTo),
      max_price: req.maxPriceCents,
      idempotency_key: req.idempotencyKey,
      metadata: { [METADATA_IDEMPOTENCY_KEY]: req.idempotencyKey },
      ...(ctx.externalRef ? { retailer_credentials_id: ctx.externalRef } : {}),
    };

    try {
      const res = await zincRequest<ZincOrderResponse>('/orders', {
        method: 'POST',
        body,
        apiKey: ctx.apiKey,
      });
      return { providerOrderId: res.id, status: res.status, alreadyExists: false };
    } catch (err) {
      // Documented Zinc semantics: an `already_exists` reply to a retry means
      // the ORIGINAL request succeeded. Reconcile instead of failing, so a
      // network blip never turns one purchase into a user-visible error — or,
      // worse, into a second purchase.
      if (err instanceof ProviderRejectedError && err.code === 'already_exists') {
        const existing = await findByIdempotencyKey(req.idempotencyKey, ctx).catch(
          (lookupErr: unknown) => {
            // The order exists; only reading it back failed. Whatever the
            // lookup's own error, that is never a refusal or "nothing was sent".
            if (
              lookupErr instanceof ProviderRejectedError &&
              lookupErr.code === 'already_exists_unresolvable'
            ) {
              throw lookupErr;
            }
            throw unresolvableReplay();
          },
        );
        if (!existing) throw unresolvableReplay();
        return { providerOrderId: existing.id, status: existing.status, alreadyExists: true };
      }
      throw err;
    }
  },

  async getOrder(providerOrderId, ctx) {
    const res = await zincRequest<ZincOrderResponse>(
      `/orders/${encodeURIComponent(providerOrderId)}`,
      { method: 'GET', apiKey: ctx.apiKey },
    );
    return normalise(res);
  },

  async findByIdempotencyKey(key, ctx) {
    const order = await findByIdempotencyKey(key, ctx);
    return order ? { providerOrderId: order.id, state: normalise(order) } : null;
  },
};
