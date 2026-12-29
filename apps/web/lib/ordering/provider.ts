import type { RetailerKey } from './retailer';

/**
 * The provider-agnostic ordering seam (PM-289).
 *
 * Zinc executes purchases today. Product identifiers and URLs are resolved
 * from the selected retailer listing before placement.
 */

export type ProviderKey = 'zinc';

export type ProviderOrderStatus =
  | 'pending'
  | 'in_progress'
  | 'order_placed'
  | 'order_failed'
  | 'cancelled'
  | 'cancelled_by_retailer';

export interface ShipTo {
  name: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postalCode: string;
  phone: string;
}

export interface OrderLineRequest {
  recommendationId: string | null;
  inventoryItemId: string;
  productUrl: string;
  retailerProductId: string | null;
  quantity: number;
  unitPriceCents: number;
  packSize?: number;
  vendorId?: string;
}

export interface OrderRequest {
  retailer: RetailerKey;
  shipTo: ShipTo;
  lines: OrderLineRequest[];
  /** Hard spend ceiling in integer cents. Never unbounded. */
  maxPriceCents: number;
  /** Generated and persisted BEFORE the outbound call, so a retry is safe. */
  idempotencyKey: string;
}

export interface ProviderContext {
  apiKey: string;
  /** The org's managed-account handle at the provider (zn_acct_*), if any. */
  externalRef: string | null;
}

export interface PlacementResult {
  providerOrderId: string;
  status: ProviderOrderStatus;
  /** True when the provider replayed a prior request for this idempotency key. */
  alreadyExists: boolean;
}

interface ProviderTotals {
  subtotalCents: number;
  taxCents: number;
  shippingCents: number;
  totalCents: number;
}

interface ProviderTracking {
  lineIndex: number;
  carrier: string | null;
  trackingNumber: string;
  status: string | null;
  estimatedDelivery: string | null;
}

interface ProviderErrorDetail {
  code: string;
  message: string;
}

export interface ProviderOrderState {
  status: ProviderOrderStatus;
  totals: ProviderTotals | null;
  tracking: ProviderTracking[];
  error: ProviderErrorDetail | null;
}

export interface OrderProvider {
  readonly key: ProviderKey;
  supports(retailer: RetailerKey): boolean;
  placeOrder(req: OrderRequest, ctx: ProviderContext): Promise<PlacementResult>;
  getOrder(providerOrderId: string, ctx: ProviderContext): Promise<ProviderOrderState>;
  /** Null only when a successful, exact lookup confirms the key is absent. */
  findByIdempotencyKey(
    key: string,
    ctx: ProviderContext,
  ): Promise<{ providerOrderId: string; state: ProviderOrderState } | null>;
}

// --- Errors ------------------------------------------------------------------

export class OrderProviderError extends Error {
  constructor(
    readonly provider: ProviderKey,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** The provider has no credentials / is not onboarded. Never a fake success. */
export class ProviderNotConfiguredError extends OrderProviderError {
  constructor(provider: ProviderKey) {
    super(provider, `${provider} is not configured for ordering`);
  }
}

/** Credentials rejected — a server or connection misconfiguration, not transient. */
export class ProviderAuthError extends OrderProviderError {}

/** The provider understood the order and refused it (stock, price, address). */
export class ProviderRejectedError extends OrderProviderError {
  constructor(
    provider: ProviderKey,
    readonly code: string,
    message: string,
  ) {
    super(provider, message);
  }
}

/** Upstream 5xx / network blip — safe to retry with the same idempotency key. */
export class ProviderTransientError extends OrderProviderError {}

export class ProviderTimeoutError extends OrderProviderError {
  constructor(provider: ProviderKey) {
    super(provider, `${provider} request timed out`);
  }
}
